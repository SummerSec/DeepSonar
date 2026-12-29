import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import {
  EGRESS_CONFIG_CHECK_PY,
  OFFICIAL_OPENSANDBOX_EGRESS_RE,
  OFFICIAL_OPENSANDBOX_EXECD_RE,
  OFFICIAL_OPENSANDBOX_SERVER_RE,
  STAGED_RESTORE_PY,
  isOfficialOpenSandboxEgressImage,
  isOfficialOpenSandboxExecdImage,
  isOfficialOpenSandboxServerImage,
  parseLiveOpenSandboxConfigOutput,
  parseOpenSandboxEgressImageFromToml,
  parseOpenSandboxExecdImageFromToml,
  parseTomlSectionImage,
  rewriteOpenSandboxConfigImagesInToml,
  rewriteOpenSandboxEgressImageInToml,
  rewriteOpenSandboxExecdImageInToml,
  rewriteTomlSectionImage,
} from "./platform-upgrade-opensandbox.mjs";

export function validateNodeInventory(inventory, registeredWorkerIds) {
  if (!inventory || Object.keys(inventory).some(key => key !== "nodes") || !Array.isArray(inventory.nodes)) throw new Error("explicit node inventory is required");
  const ids = new Set();
  const targets = new Set();
  const nodes = inventory.nodes.map(value => {
    if (!value || Object.keys(value).sort().join(",") !== "compose_files,directory,id,kind,project,ssh_host") throw new Error("invalid node inventory fields");
    const { id, kind, ssh_host, directory, project, compose_files } = value;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/.test(id) || ids.has(id)) throw new Error("invalid or duplicate node id");
    if (!["worker", "control"].includes(kind)) throw new Error("invalid node kind");
    if (typeof ssh_host !== "string" || !/^(?:[a-z_][a-z0-9_-]{0,31}@)?[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/.test(ssh_host)) throw new Error("invalid SSH host");
    if (typeof directory !== "string" || !/^\/[A-Za-z0-9._/-]+$/.test(directory) || directory.split("/").slice(1).some(part => !part || part === "." || part === "..")) throw new Error("invalid node directory");
    if (typeof project !== "string" || !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(project)) throw new Error("invalid compose project");
    if (!Array.isArray(compose_files) || !compose_files.length || new Set(compose_files).size !== compose_files.length || compose_files.some(file => typeof file !== "string" || !/^[A-Za-z0-9._/-]+$/.test(file) || file.split("/").some(part => !part || part === "." || part === ".."))) throw new Error("invalid compose files");
    const target = `${ssh_host}\n${directory}`;
    if (targets.has(target)) throw new Error("duplicate node deployment target");
    ids.add(id); targets.add(target);
    return { id, kind, ssh_host, directory, project, compose_files: [...compose_files] };
  }).sort((a, b) => a.id.localeCompare(b.id));
  if (registeredWorkerIds !== undefined) {
    if (!Array.isArray(registeredWorkerIds) || new Set(registeredWorkerIds).size !== registeredWorkerIds.length ||
      JSON.stringify([...registeredWorkerIds].sort()) !== JSON.stringify(nodes.filter(node => node.kind === "worker").map(node => node.id).sort())) throw new Error("worker inventory must match all registered remote worker IDs exactly");
  }
  return { nodes, bindingHash: createHash("sha256").update(JSON.stringify(nodes)).digest("hex") };
}

/** Self-contained actor shipped over stdin. Only Node stdlib and Docker Compose are required remotely. */
export async function remoteNodeAction(request, testDependencies = {}) {
  const fs = await import("node:fs/promises");
  const { createWriteStream } = await import("node:fs");
  const path = await import("node:path");
  const { randomUUID } = await import("node:crypto");
  const { execFile: exec, spawn, spawnSync } = await import("node:child_process");
  const { Transform, Writable } = await import("node:stream");
  const { pipeline } = await import("node:stream/promises");
  const { promisify } = await import("node:util");
  const execute = promisify(exec);
  const run = testDependencies.run ?? (async (args) => {
    try { return (await execute("docker", args, { timeout: 180_000, maxBuffer: 16 * 1024 * 1024 })).stdout; }
    catch { throw new Error("managed node Docker operation failed; target remains fenced"); }
  });
  const archiveMaxBytes = 64 * 1024 * 1024;
  const archiveLimitError = () => Object.assign(new Error("worker opensandbox backup exceeds 64 MiB"), {code: "ARCHIVE_TOO_LARGE"});
  const useStreamingBinary = Boolean(testDependencies.spawn) || (!testDependencies.runBinary && !testDependencies.spawnSync);
  const spawnDocker = testDependencies.spawn ?? spawn;
  const runBinary = testDependencies.runBinary ?? ((args, input) => {
    // spawnSync counts stderr against maxBuffer too. A Docker warning must
    // not truncate a valid archive or hide the first byte over the limit.
    const result = (testDependencies.spawnSync ?? spawnSync)("docker", args, {
      input, timeout: 180_000, maxBuffer: archiveMaxBytes,
      stdio: ["pipe", "pipe", args.includes("-czf") ? "ignore" : "pipe"],
    });
    if (args.includes("-czf") && result.stdout?.length > archiveMaxBytes) throw archiveLimitError();
    if (result.error || result.status !== 0) throw new Error("managed node Docker operation failed; target remains fenced");
    return result.stdout;
  });
  const streamDockerInputFromFile = async (args, filePath, expectedSha) => {
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    const handle = await fs.open(filePath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size === 0 || info.size > archiveMaxBytes) throw new Error("invalid worker opensandbox backup file or size");
      const child = spawnDocker("docker", args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      const stdoutChunks = [];
      let stdoutBytes = 0;
      child.stdout?.on("data", chunk => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        stdoutBytes += buf.length;
        if (stdoutBytes <= 16 * 1024 * 1024) stdoutChunks.push(buf);
      });
      child.stderr?.resume();
      let closed = false;
      const timer = setTimeout(() => { if (!closed) try { child.kill("SIGKILL"); } catch {} }, 180_000);
      timer.unref?.();
      const exitPromise = new Promise(resolve => {
        let spawnErr = null;
        child.once("error", err => { spawnErr = err; });
        child.once("close", (status, signal) => { closed = true; clearTimeout(timer); resolve({ status, signal, error: spawnErr }); });
      });
      const digestHash = createHash("sha256");
      let totalBytes = 0;
      const limiter = new Transform({
        transform(chunk, _encoding, callback) {
          totalBytes += chunk.length;
          if (totalBytes > archiveMaxBytes) { callback(archiveLimitError()); return; }
          digestHash.update(chunk);
          callback(null, chunk);
        },
      });
      let streamError = null;
      try {
        await pipeline(handle.createReadStream({ autoClose: false }), limiter, child.stdin);
      } catch (error) {
        streamError = error;
        if (!closed) try { child.kill("SIGTERM"); } catch {}
      }
      const exit = await exitPromise;
      if (streamError?.code === "ARCHIVE_TOO_LARGE") throw streamError;
      if (exit.error || exit.status !== 0) throw new Error("managed node Docker operation failed; target remains fenced");
      if (streamError && !["EPIPE", "EOF", "ERR_STREAM_DESTROYED", "ECONNRESET"].includes(streamError?.code)) throw streamError;
      if ((await handle.stat()).size !== info.size || totalBytes !== info.size) throw new Error("worker opensandbox backup size changed");
      const digest = digestHash.digest("hex");
      if (expectedSha !== undefined && digest !== expectedSha) throw new Error("worker opensandbox backup sha256 mismatch");
      return { stdout: Buffer.concat(stdoutChunks).toString("utf8"), digest };
    } finally {
      await handle.close();
    }
  };
  // The compressed volume backup shares the capture limit, not the TOML/receipt limit.
  const readArchive = async file => {
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    const handle = await fs.open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > archiveMaxBytes) throw new Error("invalid worker opensandbox backup file or size");
      const bytes = Buffer.alloc(info.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) throw new Error("worker opensandbox backup truncated while reading");
        offset += bytesRead;
      }
      if ((await handle.stat()).size !== info.size) throw new Error("worker opensandbox backup size changed");
      return bytes;
    } finally {
      await handle.close();
    }
  };
  const { node, generation, action, inventoryBindingHash } = request;
  validateNodeInventory({ nodes: [node] });
  if (!/^[a-f0-9-]{36}$/.test(generation) || !/^[a-f0-9]{64}$/.test(inventoryBindingHash)) throw new Error("invalid upgrade generation or inventory binding");
  if (!["prepare", "inspect", "fence", "inspect-source", "prepull-images"].includes(action)) throw new Error("invalid managed node action");
  const sha = value => createHash("sha256").update(value).digest("hex");
  const binding = sha(JSON.stringify(node));
  const root = await fs.realpath(node.directory);
  if (root !== node.directory) throw new Error("node directory must be canonical and not a symlink");
  for (const file of node.compose_files) {
    if (await fs.realpath(path.join(root, file)) !== path.join(root, file)) throw new Error("compose file must not traverse symlinks");
  }
  const upgradeRoot = path.join(root, ".upgrade");
  const directory = path.join(upgradeRoot, generation);
  if (action !== "inspect-source" && action !== "fence" && action !== "prepull-images") {
    await fs.mkdir(upgradeRoot, { recursive: true, mode: 0o700 });
    if (await fs.realpath(upgradeRoot) !== upgradeRoot) throw new Error("upgrade directory must not be a symlink");
    await fs.mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
    if (await fs.realpath(directory) !== directory) throw new Error("generation directory must not be a symlink");
  }
  const metadataPath = path.join(directory, "node.json");
  const overlayPath = path.join(directory, "compose.json");
  const services = node.kind === "worker" ? ["worker-agent", "opensandbox"] : ["scheduler", "web", "image-admission"];
  const base = ["compose", "--project-directory", root, "--project-name", node.project,
    ...node.compose_files.flatMap(file => ["--file", path.join(root, file)])];
  const existing = JSON.parse(await run([...base, "config", "--format", "json"]));
  if (existing.name !== node.project || services.some(service => !existing.services?.[service])) throw new Error("inventory compose project/service mismatch");
  if (node.kind === "worker" && existing.services["worker-agent"].environment?.DEEPSONAR_WORKER_NODE_ID !== node.id) throw new Error("worker inventory ID must match the configured installation identity");
  let metadata;
  if (action !== "inspect-source" && action !== "prepull-images") {
    try { metadata = JSON.parse(await fs.readFile(metadataPath, "utf8")); } catch (error) { if (error.code !== "ENOENT") throw new Error("invalid managed node state"); }
  }
  if (metadata) {
    const { request_hash, ...recorded } = metadata;
    if (sha(JSON.stringify(recorded)) !== request_hash) throw new Error("managed node state checksum mismatch");
  }
  if (metadata && (metadata.binding_hash !== binding || metadata.inventory_binding_hash !== inventoryBindingHash || metadata.generation !== generation)) throw new Error("managed node state binding mismatch");
  const compose = metadata ? [...base, "--file", overlayPath] : base;
  // Inspect only exact Compose-owned containers, never expand to an endpoint-derived target.
  async function containers(args) {
    const ids = (await run([...args, "ps", "--all", "--quiet", ...services])).trim().split(/\s+/).filter(Boolean);
    if (!ids.length) return [];
    if (ids.some(id => !/^[a-f0-9]{12,64}$/.test(id))) throw new Error("invalid compose container identity");
    const rows = JSON.parse(await run(["inspect", ...ids]));
    for (const row of rows) {
      const labels = row.Config?.Labels ?? {};
      if (labels["com.docker.compose.project"] !== node.project || labels["com.docker.compose.project.working_dir"] !== root || !services.includes(labels["com.docker.compose.service"])) throw new Error("container is outside the inventory project");
    }
    return rows;
  }
  const beforeRows = await containers(compose);
  const readNonSymlink = async (file, encoding) => {
    const info = await fs.lstat(file);
    if (info.isSymbolicLink() || !info.isFile()) throw new Error("refusing managed file symlink");
    if (info.size > 1024 * 1024) throw new Error("managed file exceeds 1 MiB");
    return fs.readFile(file, encoding);
  };
  const beforeOpenSandbox = beforeRows.find(row => row.Config?.Labels?.["com.docker.compose.service"] === "opensandbox");
  const osMounts = (beforeOpenSandbox?.Mounts ?? []).filter(mount => mount?.Destination === "/var/lib/opensandbox");
  const declaresDataVolume = (existing.services.opensandbox?.volumes ?? []).some(v =>
    typeof v === "string" ? v.includes(":/var/lib/opensandbox") : v?.target === "/var/lib/opensandbox");
  const workerMountSpec = (mount, readonly) => {
    if (mount.Type === "volume" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,255}$/.test(mount.Name ?? "")) {
      return `type=volume,source=${mount.Name},target=/opensandbox-data${readonly ? ",readonly" : ""}`;
    }
    if (mount.Type === "bind" && typeof mount.Source === "string" && mount.Source && !/[,\r\n\0]/.test(mount.Source)) {
      return `type=bind,source=${mount.Source},target=/opensandbox-data${readonly ? ",readonly" : ""}`;
    }
    throw new Error("worker opensandbox storage mount unsupported");
  };
  const assertSafeWorkerListing = listing => {
    const entries = listing.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (!entries.length || entries.some(entry => {
      const normalized = entry.replaceAll("\\", "/");
      return normalized.startsWith("/") || normalized.split("/").includes("..");
    })) throw new Error("worker opensandbox backup archive contains unsafe entry");
  };
  const verifyWorkerArchive = (helperImage, bytes, expectedSha, preflight = false) => {
    if (!Buffer.isBuffer(bytes) || !bytes.length) throw new Error("worker opensandbox backup archive is empty");
    if (bytes.length > archiveMaxBytes) throw archiveLimitError();
    const digest = sha(bytes);
    if (expectedSha !== undefined && digest !== expectedSha) throw new Error("worker opensandbox backup sha256 mismatch");
    const listing = runBinary([
      "run", "--rm", ...(preflight ? ["--pull=never"] : []), "-i", "--network=none", "--read-only", "--cap-drop=ALL",
      "--security-opt=no-new-privileges", "--pids-limit=64", "--memory=256m",
      "--entrypoint=tar", helperImage, "-tzf", "-",
    ], bytes).toString();
    assertSafeWorkerListing(listing);
    return digest;
  };
  const verifyWorkerArchiveFile = async (helperImage, filePath, expectedSha, preflight = false) => {
    if (!useStreamingBinary) {
      return verifyWorkerArchive(helperImage, await readArchive(filePath), expectedSha, preflight);
    }
    const { stdout: listing, digest } = await streamDockerInputFromFile([
      "run", "--rm", ...(preflight ? ["--pull=never"] : []), "-i", "--network=none", "--read-only", "--cap-drop=ALL",
      "--security-opt=no-new-privileges", "--pids-limit=64", "--memory=256m",
      "--entrypoint=tar", helperImage, "-tzf", "-",
    ], filePath, expectedSha);
    assertSafeWorkerListing(listing);
    return digest;
  };
  const helperImage = existing.services["worker-agent"]?.image;
  const captureWorkerArchive = async (preflight = false, targetFilePath = null) => {
    if (typeof helperImage !== "string" || !helperImage) throw new Error("worker helper image unavailable");
    const tarArgs = [
      "run", "--rm", ...(preflight ? ["--pull=never"] : []), "--network=none", "--read-only", "--cap-drop=ALL",
      "--security-opt=no-new-privileges", "--pids-limit=64", "--memory=256m",
      "--mount", workerMountSpec(osMounts[0], true),
      "--entrypoint=tar", helperImage, "-czf", "-", "-C", "/opensandbox-data", ".",
    ];
    if (!useStreamingBinary) {
      const raw = runBinary(tarArgs);
      const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      const backupSha = verifyWorkerArchive(helperImage, bytes, undefined, preflight);
      return { bytes, backupSha, streamedToFile: false };
    }
    const child = spawnDocker("docker", tarArgs, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    let closed = false;
    const timer = setTimeout(() => { if (!closed) try { child.kill("SIGKILL"); } catch {} }, 180_000);
    timer.unref?.();
    const exitPromise = new Promise(resolve => {
      let spawnErr = null;
      child.once("error", err => { spawnErr = err; });
      child.once("close", (status, signal) => { closed = true; clearTimeout(timer); resolve({ status, signal, error: spawnErr }); });
    });
    const digestHash = createHash("sha256");
    let totalBytes = 0;
    const limiter = new Transform({
      transform(chunk, _encoding, callback) {
        totalBytes += chunk.length;
        if (totalBytes > archiveMaxBytes) { callback(archiveLimitError()); return; }
        digestHash.update(chunk);
        callback(null, chunk);
      },
    });
    let tempPath = null;
    let fileHandle = null;
    let sink;
    if (targetFilePath) {
      const current = await fs.lstat(targetFilePath).catch(error => { if (error.code !== "ENOENT") throw error; return null; });
      if (current?.isSymbolicLink()) throw new Error("refusing managed file symlink");
      tempPath = `${targetFilePath}.tmp-${randomUUID()}`;
      fileHandle = await fs.open(tempPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      sink = createWriteStream(tempPath, { fd: fileHandle.fd, autoClose: false });
    } else {
      sink = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    }
    let streamError = null;
    try {
      await pipeline(child.stdout, limiter, sink);
    } catch (error) {
      streamError = error;
      if (!closed) try { child.kill("SIGTERM"); } catch {}
    }
    const exit = await exitPromise;
    try {
      if (streamError?.code === "ARCHIVE_TOO_LARGE") throw streamError;
      if (exit.error || exit.status !== 0) throw new Error("managed node Docker operation failed; target remains fenced");
      if (streamError) throw streamError;
      if (totalBytes === 0) throw new Error("worker opensandbox backup archive is empty");
      const backupSha = digestHash.digest("hex");
      if (targetFilePath && fileHandle && tempPath) {
        await fileHandle.sync();
        await fileHandle.close();
        fileHandle = null;
        await fs.rename(tempPath, targetFilePath);
        tempPath = null;
        const parent = await fs.open(path.dirname(targetFilePath), "r");
        try { await parent.sync(); } finally { await parent.close(); }
        await verifyWorkerArchiveFile(helperImage, targetFilePath, backupSha, preflight);
        return { bytes: null, backupSha, streamedToFile: true };
      }
      return { bytes: null, backupSha, streamedToFile: false };
    } finally {
      if (fileHandle) await fileHandle.close().catch(() => {});
      if (tempPath) await fs.unlink(tempPath).catch(() => {});
    }
  };
  // A stopped, never-replaced source instance can be resumed only with a
  // matching pre-drain identity and a newly verified, unchanged volume.
  const sourceVolumeIdentity = () => {
    if (osMounts.length !== 1 || !/^[a-f0-9]{64}$/.test(beforeOpenSandbox?.Id ?? "")
      || !beforeOpenSandbox.State?.StartedAt) return null;
    return sha(JSON.stringify([beforeOpenSandbox.Id, beforeOpenSandbox.State.StartedAt,
      beforeOpenSandbox.Config.Image, workerMountSpec(osMounts[0], true), osMounts[0].Source]));
  };
  const stoppedSourceMatches = () => beforeOpenSandbox?.State?.Status === "exited"
    && beforeOpenSandbox.State.Running === false && Boolean(request.sourceVolume?.identity)
    && sourceVolumeIdentity() === request.sourceVolume.identity;
  const volumeDigest = () => {
    const digest = runBinary([
      "run", "--rm", "--pull=never", "--network=none", "--read-only", "--cap-drop=ALL",
      "--security-opt=no-new-privileges", "--pids-limit=64", "--memory=256m",
      "--mount", workerMountSpec(osMounts[0], true), "--entrypoint=/bin/bash", helperImage,
      "-o", "pipefail", "-c", "tar --sort=name -cf - -C /opensandbox-data . | sha256sum",
    ]).toString().trim().split(/\s+/)[0];
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("worker source volume digest unavailable");
    return digest;
  };
  const resolveWorkerActualConfigSource = async () => {
    let configSource = null;
    if (beforeOpenSandbox) {
      const configMounts = (beforeOpenSandbox.Mounts ?? []).filter(mount => mount?.Destination === "/etc/opensandbox/config.toml");
      if (configMounts.length !== 1 || configMounts[0].Type !== "bind" || typeof configMounts[0].Source !== "string" || !configMounts[0].Source) {
        throw new Error("worker opensandbox config.toml mount unavailable");
      }
      configSource = configMounts[0].Source;
    } else {
      const configVolume = (existing.services.opensandbox?.volumes ?? []).find(entry => {
        if (typeof entry === "string") {
          const parts = entry.split(":");
          return parts.length >= 2 && parts[1] === "/etc/opensandbox/config.toml";
        }
        return entry && typeof entry === "object" && entry.target === "/etc/opensandbox/config.toml";
      });
      const rawConfigSource = typeof configVolume === "string"
        ? configVolume.split(":")[0]
        : configVolume?.source;
      if (typeof rawConfigSource !== "string" || !rawConfigSource) {
        throw new Error("worker opensandbox config.toml mount unavailable");
      }
      configSource = path.isAbsolute(rawConfigSource) ? rawConfigSource : path.resolve(root, rawConfigSource);
    }
    let hostBytes;
    try {
      hostBytes = await readNonSymlink(configSource);
    } catch {
      throw new Error("worker opensandbox config.toml mount unavailable");
    }
    const hostText = hostBytes.toString("utf8");
    const hostExecdImage = parseOpenSandboxExecdImageFromToml(hostText);
    if (!isOfficialOpenSandboxExecdImage(hostExecdImage)) {
      throw new Error("worker opensandbox config.toml [runtime].execd_image is unsupported");
    }
    const hostEgressImage = parseOpenSandboxEgressImageFromToml(hostText);
    if (!isOfficialOpenSandboxEgressImage(hostEgressImage)) {
      throw new Error("worker opensandbox config.toml [egress].image is unsupported");
    }
    if (beforeOpenSandbox?.State?.Running === true) {
      const liveRaw = await run(["exec", beforeOpenSandbox.Id, "/app/.venv/bin/python3", "-c", EGRESS_CONFIG_CHECK_PY]);
      const live = parseLiveOpenSandboxConfigOutput(liveRaw);
      if (!live.bytes.equals(hostBytes)) {
        throw new Error("worker opensandbox host config.toml differs from running container");
      }
      return {
        bytes: live.bytes,
        sha256: live.sha256,
        execdImage: live.execdImage,
        egressImage: live.egressImage,
        configSource,
        containerImage: typeof beforeOpenSandbox.Config?.Image === "string" ? beforeOpenSandbox.Config.Image.trim() : null,
      };
    }
    return {
      bytes: hostBytes,
      sha256: sha(hostBytes),
      execdImage: hostExecdImage,
      egressImage: hostEgressImage,
      configSource,
      containerImage: typeof beforeOpenSandbox?.Config?.Image === "string" ? beforeOpenSandbox.Config.Image.trim() : null,
    };
  };
  const pullImageRefs = async refs => {
    const pulled = [];
    for (const digestRef of refs.filter(Boolean)) {
      let cached = true;
      try { await run(["image", "inspect", digestRef]); } catch { cached = false; }
      if (!cached) {
        await run(["pull", digestRef]);
        await run(["image", "inspect", digestRef]);
      }
      pulled.push(digestRef);
    }
    return pulled;
  };
  if (action === "prepull-images") {
    if (node.kind !== "worker") throw new Error("prepull-images only supports worker nodes");
    if (request.opensandboxImage !== undefined && !isOfficialOpenSandboxServerImage(request.opensandboxImage)) {
      throw new Error("candidate opensandbox digest reference is required");
    }
    if (request.opensandboxExecdImage !== undefined && !isOfficialOpenSandboxExecdImage(request.opensandboxExecdImage)) {
      throw new Error("candidate opensandbox execd digest reference is required");
    }
    if (request.opensandboxEgressImage !== undefined && !isOfficialOpenSandboxEgressImage(request.opensandboxEgressImage)) {
      throw new Error("candidate opensandbox egress digest reference is required");
    }
    const images = await pullImageRefs([
      request.opensandboxImage,
      request.opensandboxExecdImage,
      request.opensandboxEgressImage,
    ]);
    return {
      node_id: node.id,
      kind: node.kind,
      generation,
      binding_hash: binding,
      inventory_binding_hash: inventoryBindingHash,
      images,
    };
  }
  if (action === "inspect-source") {
    if (node.kind !== "worker") throw new Error("inspect-source only supports worker nodes");
    const actual = await resolveWorkerActualConfigSource();
    if (actual.containerImage && !isOfficialOpenSandboxServerImage(actual.containerImage)) {
      throw new Error("worker opensandbox container image is unsupported");
    }
    if (request.opensandboxImage !== undefined) {
      if (!isOfficialOpenSandboxServerImage(request.opensandboxImage)) throw new Error("invalid target Server image");
      if (actual.containerImage && actual.containerImage !== request.opensandboxImage) {
        // Discard the live sample. Only the stopped capture can become a rollback backup.
        if (osMounts.length === 1) await captureWorkerArchive(true);
        else if (declaresDataVolume || osMounts.length) throw new Error("worker opensandbox durable storage mount unavailable");
      }
    }
    return {
      node_id: node.id,
      kind: node.kind,
      generation,
      binding_hash: binding,
      inventory_binding_hash: inventoryBindingHash,
      source_volume_identity: request.opensandboxImage && actual.containerImage !== request.opensandboxImage
        ? sourceVolumeIdentity() : null,
      opensandbox_image: actual.containerImage,
      opensandbox_execd_image: actual.execdImage,
      opensandbox_egress_image: actual.egressImage,
      opensandbox_config_sha256: actual.sha256,
    };
  }
  if (action === "fence") {
    await run([...compose, "stop", ...services]);
    return { node_id: node.id, kind: node.kind, generation, binding_hash: binding, inventory_binding_hash: inventoryBindingHash, stopped: true };
  }
  async function privateWrite(file, value) {
    const current = await fs.lstat(file).catch(error => { if (error.code !== "ENOENT") throw error; return null; });
    if (current?.isSymbolicLink()) throw new Error("refusing managed file symlink");
    const temporary = `${file}.tmp-${randomUUID()}`;
    const handle = await fs.open(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try {
      await handle.writeFile(value); await handle.sync();
      await handle.close();
      await fs.rename(temporary, file);
      const parent = await fs.open(path.dirname(file), "r");
      try { await parent.sync(); } finally { await parent.close(); }
    } finally { await handle.close().catch(() => {}); await fs.unlink(temporary).catch(() => {}); }
  }
  const restoreIntentPath = path.join(directory, "source-restore-intent.json");
  const completionPath = path.join(directory, "source-restored.json");
  let captureFailureRestore = null;
  const serviceIdentity = rows => services.map(service => {
    const row = rows.find(r => r.Config.Labels["com.docker.compose.service"] === service);
    if (!row?.State?.Running || (row.State.Health && row.State.Health.Status !== "healthy")
      || !row.State.StartedAt || !row.Id) throw new Error("restored worker instance unavailable");
    return [row.Id, row.State.StartedAt];
  });
  const volumeBinding = rows => {
    const row = rows.find(r => r.Config.Labels["com.docker.compose.service"] === "opensandbox");
    const mounts = row?.Mounts?.filter(m => m.Destination === "/var/lib/opensandbox") ?? [];
    if (mounts.length !== 1) throw new Error("restored worker volume unavailable");
    return sha(JSON.stringify([workerMountSpec(mounts[0], true), mounts[0].Source]));
  };
  const recordRestored = (intent, instances) => privateWrite(completionPath,
    JSON.stringify({ intent_sha256: sha(JSON.stringify(intent)), instances }));
  if (action === "prepare") {
    const { version } = request;
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("invalid target release version");
    const environment = { DEEPSONAR_VERSION: version, [node.kind === "worker" ? "DEEPSONAR_DEPLOYMENT_GENERATION" : "DEEPSONAR_UPGRADE_GENERATION"]: generation };
    const overlay = { services: {} };
    const evidence = { node_id: node.id, kind: node.kind, generation, version, binding_hash: binding, inventory_binding_hash: inventoryBindingHash };
    let rewrittenOpensandboxConfig = null;
    let workerConfigSourceBackup = null;
    if (node.kind === "worker") {
      if (typeof request.generationToken !== "string" || request.generationToken.length < 32 || request.generationToken.length > 512) throw new Error("worker generation enrollment token is required");
      for (const key of ["workerScript", "workerContract"]) if (typeof request[key] !== "string" || !request[key] || request[key].length > 1024 * 1024) throw new Error("trusted candidate worker scripts are required");
      environment.DEEPSONAR_WORKER_GENERATION_TOKEN = request.generationToken;
      evidence.script_sha256 = sha(request.workerScript);
      evidence.contract_sha256 = sha(request.workerContract);
      if (evidence.script_sha256 !== request.workerScriptSha256 || evidence.contract_sha256 !== request.workerContractSha256) throw new Error("candidate worker script content hash mismatch");
      evidence.token_sha256 = sha(request.generationToken);
      overlay.services["worker-agent"] = { environment, volumes: [
        { type: "bind", source: path.join(directory, "worker-register.mjs"), target: "/agent/worker-register.mjs", read_only: true },
        { type: "bind", source: path.join(directory, "worker-register-contract.mjs"), target: "/agent/worker-register-contract.mjs", read_only: true },
      ] };
      if (request.opensandboxImage !== undefined) {
        if (typeof request.opensandboxImage !== "string" || !/^docker\.io\/opensandbox\/server@sha256:[a-f0-9]{64}$/.test(request.opensandboxImage)) {
          throw new Error("candidate opensandbox digest reference is required");
        }
        evidence.opensandbox_image = request.opensandboxImage;
        overlay.services.opensandbox = { ...(overlay.services.opensandbox ?? {}), image: request.opensandboxImage };
        if (existing.services["opensandbox-resource-preflight"]) {
          overlay.services["opensandbox-resource-preflight"] = { image: request.opensandboxImage };
        }
      }
      if (request.restoreOpensandboxConfigFromGeneration !== undefined && !/^[a-f0-9-]{36}$/.test(request.restoreOpensandboxConfigFromGeneration)) {
        throw new Error("invalid opensandbox config rollback backup generation");
      }
      if (request.opensandboxExecdImage !== undefined || request.opensandboxEgressImage !== undefined || request.restoreOpensandboxConfigFromGeneration !== undefined) {
        if (request.opensandboxExecdImage !== undefined && !isOfficialOpenSandboxExecdImage(request.opensandboxExecdImage)) {
          throw new Error("candidate opensandbox execd digest reference is required");
        }
        if (request.opensandboxEgressImage !== undefined && !isOfficialOpenSandboxEgressImage(request.opensandboxEgressImage)) {
          throw new Error("candidate opensandbox egress digest reference is required");
        }
        if (request.expectedSourceOpensandboxExecdImage !== undefined && !isOfficialOpenSandboxExecdImage(request.expectedSourceOpensandboxExecdImage)) {
          throw new Error("expected source opensandbox execd digest reference is invalid");
        }
        if (request.expectedSourceOpensandboxEgressImage !== undefined && !isOfficialOpenSandboxEgressImage(request.expectedSourceOpensandboxEgressImage)) {
          throw new Error("expected source opensandbox egress digest reference is invalid");
        }
        if (request.expectedSourceOpensandboxConfigSha256 !== undefined && !/^[a-f0-9]{64}$/.test(request.expectedSourceOpensandboxConfigSha256)) {
          throw new Error("expected source opensandbox config sha256 is invalid");
        }
        let targetExecdImage = request.opensandboxExecdImage;
        let targetEgressImage = request.opensandboxEgressImage;
        if (request.restoreOpensandboxConfigFromGeneration) {
          const sourceDir = path.join(upgradeRoot, request.restoreOpensandboxConfigFromGeneration);
          let sourceDirExists = true;
          let realSourceDir = null;
          try {
            realSourceDir = await fs.realpath(sourceDir);
          } catch (error) {
            if (error.code === "ENOENT") sourceDirExists = false;
            else throw new Error("invalid worker opensandbox config backup directory");
          }
          if (!sourceDirExists) {
            const currentSource = await resolveWorkerActualConfigSource();
            if ((targetExecdImage && currentSource.execdImage !== targetExecdImage)
              || (targetEgressImage && currentSource.egressImage !== targetEgressImage)
              || (!targetExecdImage && !targetEgressImage)) {
              throw new Error("worker opensandbox config rollback backup directory missing; refusing to apply unverified config digest");
            }
            if (request.expectedSourceOpensandboxConfigSha256 && currentSource.sha256 !== request.expectedSourceOpensandboxConfigSha256) {
              throw new Error("worker opensandbox config rollback bytes mismatch");
            }
            targetExecdImage = currentSource.execdImage;
            targetEgressImage = currentSource.egressImage;
            rewrittenOpensandboxConfig = currentSource.bytes;
          } else {
            if (realSourceDir !== sourceDir) throw new Error("worker opensandbox config backup directory must not be a symlink");
            let origConfigMeta;
            try {
              origConfigMeta = JSON.parse(await readNonSymlink(path.join(sourceDir, "opensandbox-config-backup.json"), "utf8"));
            } catch {
              throw new Error("worker opensandbox config rollback backup receipt missing");
            }
            if (!origConfigMeta
              || origConfigMeta.generation !== request.restoreOpensandboxConfigFromGeneration
              || origConfigMeta.binding_hash !== binding
              || !isOfficialOpenSandboxExecdImage(origConfigMeta.previous_opensandbox_execd_image)
              || !isOfficialOpenSandboxEgressImage(origConfigMeta.previous_opensandbox_egress_image)
              || !/^[a-f0-9]{64}$/.test(origConfigMeta.source_config_sha256 ?? "")) {
              throw new Error("worker opensandbox config rollback backup binding mismatch");
            }
            if (targetExecdImage && targetExecdImage !== origConfigMeta.previous_opensandbox_execd_image) {
              throw new Error("worker opensandbox execd rollback digest disagrees with node actual pre-upgrade source");
            }
            if (targetEgressImage && targetEgressImage !== origConfigMeta.previous_opensandbox_egress_image) {
              throw new Error("worker opensandbox egress rollback digest disagrees with node actual pre-upgrade source");
            }
            const sourceBytes = await readNonSymlink(path.join(sourceDir, "opensandbox-config-source.toml"));
            const sourceText = sourceBytes.toString("utf8");
            if (sha(sourceBytes) !== origConfigMeta.source_config_sha256
              || (request.expectedSourceOpensandboxConfigSha256 && request.expectedSourceOpensandboxConfigSha256 !== origConfigMeta.source_config_sha256)
              || parseOpenSandboxExecdImageFromToml(sourceText) !== origConfigMeta.previous_opensandbox_execd_image
              || parseOpenSandboxEgressImageFromToml(sourceText) !== origConfigMeta.previous_opensandbox_egress_image) {
              throw new Error("worker opensandbox config rollback backup integrity mismatch");
            }
            targetExecdImage = origConfigMeta.previous_opensandbox_execd_image;
            targetEgressImage = origConfigMeta.previous_opensandbox_egress_image;
            rewrittenOpensandboxConfig = sourceBytes;
          }
        } else {
          const configMetaPath = path.join(directory, "opensandbox-config-backup.json");
          const configSourcePath = path.join(directory, "opensandbox-config-source.toml");
          const existingConfigMeta = await readNonSymlink(configMetaPath, "utf8").then(JSON.parse).catch(error => {
            if (error.code === "ENOENT") return null;
            throw new Error("invalid worker opensandbox config backup receipt");
          });
          let baseSourceBytes;
          let baseSourceExecdImage;
          let baseSourceEgressImage;
          let baseSourceSha;
          if (existingConfigMeta) {
            const effectiveTargetExecd = targetExecdImage ?? existingConfigMeta.previous_opensandbox_execd_image;
            const effectiveTargetEgress = targetEgressImage ?? existingConfigMeta.previous_opensandbox_egress_image;
            if (existingConfigMeta.generation !== generation
              || existingConfigMeta.binding_hash !== binding
              || existingConfigMeta.target_opensandbox_execd_image !== effectiveTargetExecd
              || existingConfigMeta.target_opensandbox_egress_image !== effectiveTargetEgress
              || !isOfficialOpenSandboxExecdImage(existingConfigMeta.previous_opensandbox_execd_image)
              || !isOfficialOpenSandboxEgressImage(existingConfigMeta.previous_opensandbox_egress_image)
              || !/^[a-f0-9]{64}$/.test(existingConfigMeta.source_config_sha256 ?? "")) {
              throw new Error("worker opensandbox config backup binding mismatch");
            }
            baseSourceBytes = await readNonSymlink(configSourcePath);
            baseSourceSha = sha(baseSourceBytes);
            const sourceText = baseSourceBytes.toString("utf8");
            if (baseSourceSha !== existingConfigMeta.source_config_sha256
              || parseOpenSandboxExecdImageFromToml(sourceText) !== existingConfigMeta.previous_opensandbox_execd_image
              || parseOpenSandboxEgressImageFromToml(sourceText) !== existingConfigMeta.previous_opensandbox_egress_image) {
              throw new Error("worker opensandbox config backup integrity mismatch");
            }
            baseSourceExecdImage = existingConfigMeta.previous_opensandbox_execd_image;
            baseSourceEgressImage = existingConfigMeta.previous_opensandbox_egress_image;
          } else {
            if (metadata) throw new Error("worker opensandbox config backup receipt missing after preparation");
            const actualSource = await resolveWorkerActualConfigSource();
            baseSourceBytes = actualSource.bytes;
            baseSourceExecdImage = actualSource.execdImage;
            baseSourceEgressImage = actualSource.egressImage;
            baseSourceSha = actualSource.sha256;
          }
          // A failed cold pull leaves a receipt but no node.json. Always bind the
          // source to the host's pre-fence snapshot, including same-generation retries.
          if (request.expectedSourceOpensandboxExecdImage && baseSourceExecdImage !== request.expectedSourceOpensandboxExecdImage) {
            throw new Error("worker opensandbox actual execd digest disagrees with expected pre-upgrade source");
          }
          if (request.expectedSourceOpensandboxEgressImage && baseSourceEgressImage !== request.expectedSourceOpensandboxEgressImage) {
            throw new Error("worker opensandbox actual egress digest disagrees with expected pre-upgrade source");
          }
          if (request.expectedSourceOpensandboxConfigSha256 && baseSourceSha !== request.expectedSourceOpensandboxConfigSha256) {
            throw new Error("worker opensandbox actual config bytes disagree with expected pre-upgrade source");
          }
          if (!existingConfigMeta) {
            workerConfigSourceBackup = {
              bytes: baseSourceBytes,
              meta: {
                kind: "backup",
                generation,
                binding_hash: binding,
                previous_opensandbox_execd_image: baseSourceExecdImage,
                previous_opensandbox_egress_image: baseSourceEgressImage,
                source_config_sha256: baseSourceSha,
                target_opensandbox_execd_image: targetExecdImage ?? baseSourceExecdImage,
                target_opensandbox_egress_image: targetEgressImage ?? baseSourceEgressImage,
              },
            };
          }
          targetExecdImage = targetExecdImage ?? baseSourceExecdImage;
          targetEgressImage = targetEgressImage ?? baseSourceEgressImage;
          rewrittenOpensandboxConfig = Buffer.from(
            rewriteOpenSandboxConfigImagesInToml(baseSourceBytes.toString("utf8"), {
              execdImage: targetExecdImage,
              egressImage: targetEgressImage,
            }),
            "utf8",
          );
          evidence.previous_opensandbox_execd_image = baseSourceExecdImage;
          evidence.previous_opensandbox_egress_image = baseSourceEgressImage;
          evidence.opensandbox_config_source_sha256 = baseSourceSha;
        }
        evidence.opensandbox_execd_image = targetExecdImage;
        evidence.opensandbox_egress_image = targetEgressImage;
        evidence.opensandbox_config_sha256 = sha(rewrittenOpensandboxConfig);
        overlay.services.opensandbox = {
          ...(overlay.services.opensandbox ?? {}),
          volumes: [
            { type: "bind", source: path.join(directory, "opensandbox-config.toml"), target: "/etc/opensandbox/config.toml", read_only: true },
          ],
        };
      }
      if (request.restoreOpensandboxBackupFromGeneration !== undefined && !/^[a-f0-9-]{36}$/.test(request.restoreOpensandboxBackupFromGeneration)) {
        throw new Error("invalid opensandbox rollback backup generation");
      }
    } else {
      let databaseUrl = request.databaseUrl;
      if (request.databaseIdentity !== undefined) {
        const identity = request.databaseIdentity;
        if (databaseUrl !== undefined || !identity || Object.keys(identity).sort().join(",") !== "database,password,role" ||
          !/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(identity.role ?? "") || !/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(identity.database ?? "") ||
          typeof identity.password !== "string" || !identity.password || identity.password.length > 512 || identity.role !== request.runtimeRole) throw new Error("invalid candidate database identity");
        const original = existing.services.scheduler.environment?.DATABASE_URL;
        if (typeof original !== "string" || !/^postgres(?:ql)?:\/\//.test(original)) throw new Error("existing remote database endpoint is required");
        const target = new URL(original.replaceAll("$$", "$"));
        target.username = identity.role;
        target.password = identity.password;
        target.pathname = `/${identity.database}`;
        databaseUrl = target.href;
      }
      if (typeof databaseUrl !== "string" || !/^postgres(?:ql)?:\/\/[^\s]+$/.test(databaseUrl) || databaseUrl.length > 4096) throw new Error("candidate database URL is required");
      if (!/^[a-zA-Z0-9_-]{1,63}$/.test(request.runtimeRole ?? "")) throw new Error("candidate runtime database role is required");
      environment.DATABASE_URL = databaseUrl;
      environment.DEEPSONAR_RUNTIME_ROLE = request.runtimeRole;
      evidence.database_sha256 = sha(databaseUrl);
      evidence.runtime_role = request.runtimeRole;
      evidence.images = {};
      for (const service of services) {
        const ref = request.images?.[service];
        if (typeof ref !== "string" || !new RegExp(`^[a-z0-9.-]+(?::[0-9]{1,5})?/[a-z0-9._/-]+/deepsonar-${service}@sha256:[a-f0-9]{64}$`).test(ref)) throw new Error("candidate platform digest references are required");
        const registryPort = ref.split("/")[0].split(":")[1];
        if (registryPort && (Number(registryPort) < 1 || Number(registryPort) > 65535)) throw new Error("invalid registry port");
        evidence.images[service] = ref;
        overlay.services[service] = { image: ref, environment };
      }
    }
    if (request.restoreOpensandboxBackupFromGeneration && metadata) {
      const readRecord = file => readNonSymlink(file, "utf8").then(JSON.parse).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      const intent = await readRecord(restoreIntentPath);
      const completed = await readRecord(completionPath);
      if (completed || (intent && !stoppedSourceMatches())) {
        // Compose may have replaced both services before --wait returned. Neither
        // node.json nor the write-ahead record alone proves a successful restart.
        if (!intent || intent.request_hash !== sha(JSON.stringify(evidence)) || intent.request_hash !== metadata.request_hash
          || intent.from !== request.restoreOpensandboxBackupFromGeneration
          || intent.from !== request.restoreOpensandboxConfigFromGeneration
          || intent.source_identity !== request.sourceVolume?.identity
          || intent.config_sha256 !== request.sourceVolume?.configSha256
          || intent.config_sha256 !== evidence.opensandbox_config_sha256
          || intent.volume !== volumeBinding(beforeRows)
          || !beforeOpenSandbox?.Config?.Env?.includes(`DEEPSONAR_ROLLBACK_GENERATION=${generation}`)) {
          throw new Error("restored worker rollback identity mismatch");
        }
        const instances = serviceIdentity(beforeRows);
        if (completed && (completed.intent_sha256 !== sha(JSON.stringify(intent))
          || JSON.stringify(completed.instances) !== JSON.stringify(instances))) {
          throw new Error("restored worker instance changed");
        }
        const verified = await verifyPrepared(beforeRows);
        if (!completed) await recordRestored(intent, instances);
        return verified;
      }
    }
    const requestHash = sha(JSON.stringify(evidence));
    if (metadata && metadata.request_hash !== requestHash) throw new Error("generation already bound to a different candidate");
    const ensureWorkerImages = async () => {
      await pullImageRefs([
        evidence.opensandbox_image,
        evidence.opensandbox_execd_image,
        evidence.opensandbox_egress_image,
      ]);
    };
    const restoringWorker = node.kind === "worker"
      && Boolean(request.restoreOpensandboxBackupFromGeneration || request.restoreOpensandboxConfigFromGeneration);
    // Verify rollback dependencies before touching the source volume.
    if (restoringWorker) await ensureWorkerImages();
    await run([...compose, "stop", ...services]);
    if (node.kind === "worker" && request.opensandboxImage) {
      const backupMetaPath = path.join(directory, "opensandbox-backup.json");
      const backupFilePath = path.join(directory, "opensandbox-data.tar.gz");
      if (request.restoreOpensandboxBackupFromGeneration) {
        const sourceDir = path.join(upgradeRoot, request.restoreOpensandboxBackupFromGeneration);
        let sourceDirExists = true;
        let realSourceDir = null;
        try {
          realSourceDir = await fs.realpath(sourceDir);
        } catch (error) {
          if (error.code === "ENOENT") sourceDirExists = false;
          else throw new Error("invalid worker opensandbox backup directory");
        }
        if (!sourceDirExists) {
          // Only safe when positive container evidence proves this worker never switched away from the rollback image.
          if (beforeOpenSandbox?.Config?.Image !== request.opensandboxImage) {
            throw new Error("worker opensandbox rollback backup directory missing; refusing to start old image on potentially migrated volume");
          }
        } else {
          if (realSourceDir !== sourceDir) throw new Error("worker opensandbox backup directory must not be a symlink");
          let origMeta;
          try {
            origMeta = JSON.parse(await readNonSymlink(path.join(sourceDir, "opensandbox-backup.json"), "utf8"));
          } catch {
            throw new Error("worker opensandbox rollback backup receipt missing; refusing to start old image on potentially migrated volume");
          }
          if (!origMeta || origMeta.generation !== request.restoreOpensandboxBackupFromGeneration || origMeta.binding_hash !== binding) {
            throw new Error("worker opensandbox rollback backup binding mismatch");
          }
          if (origMeta.kind === "capture_failed") {
            const exists = async file => fs.lstat(path.join(sourceDir, file)).then(() => true).catch(error => {
              if (error.code === "ENOENT") return false;
              throw error;
            });
            if (!stoppedSourceMatches() || !["over_limit", "capture_error"].includes(origMeta.reason)
              || origMeta.inventory_binding_hash !== inventoryBindingHash
              || origMeta.source_identity !== request.sourceVolume.identity
              || origMeta.previous_opensandbox_image !== request.opensandboxImage
              || beforeOpenSandbox.Config.Image !== request.opensandboxImage
              || request.restoreOpensandboxConfigFromGeneration !== origMeta.generation
              || evidence.opensandbox_config_sha256 !== request.sourceVolume.configSha256
              || origMeta.source_config_sha256 !== request.sourceVolume.configSha256
              || await exists("node.json") || await exists("compose.json")
              || await exists("opensandbox-data.tar.gz") || volumeDigest() !== origMeta.volume_sha256) {
              throw new Error("worker capture failure does not prove unchanged stopped source");
            }
            overlay.services.opensandbox.environment = { DEEPSONAR_ROLLBACK_GENERATION: generation };
            captureFailureRestore = { request_hash: requestHash, from: origMeta.generation,
              config_sha256: origMeta.source_config_sha256, source_identity: origMeta.source_identity,
              volume: volumeBinding(beforeRows) };
          } else if (origMeta.kind === "unchanged") {
            if (origMeta.opensandbox_image !== request.opensandboxImage || beforeOpenSandbox?.Config?.Image !== request.opensandboxImage) {
              throw new Error("worker opensandbox rollback unchanged receipt contradicts running container image");
            }
          } else if (origMeta.kind === "no_volume") {
            if (declaresDataVolume || osMounts.length !== 0 || origMeta.previous_opensandbox_image !== request.opensandboxImage) {
              throw new Error("worker opensandbox rollback no_volume receipt mismatch");
            }
          } else if (origMeta.kind === "backup" || (origMeta.kind === undefined && origMeta.backup_sha256)) {
            if (origMeta.previous_opensandbox_image !== request.opensandboxImage || !/^[a-f0-9]{64}$/.test(origMeta.backup_sha256 ?? "")) {
              throw new Error("worker opensandbox rollback backup binding mismatch");
            }
            if (osMounts.length !== 1 || typeof helperImage !== "string" || !helperImage) throw new Error("worker opensandbox durable storage mount unavailable");
            const sourceArchivePath = path.join(sourceDir, "opensandbox-data.tar.gz");
            const restoreArgs = [
              "run", "--rm", "-i", "--network=none", "--read-only", "--cap-drop=ALL",
              "--security-opt=no-new-privileges", "--pids-limit=64", "--memory=256m",
              "--mount", workerMountSpec(osMounts[0], false),
              "--entrypoint=/app/.venv/bin/python3", request.opensandboxImage, "-c", STAGED_RESTORE_PY,
            ];
            let restoreOutput;
            if (useStreamingBinary) {
              await verifyWorkerArchiveFile(helperImage, sourceArchivePath, origMeta.backup_sha256);
              ({ stdout: restoreOutput } = await streamDockerInputFromFile(restoreArgs, sourceArchivePath, origMeta.backup_sha256));
              restoreOutput = restoreOutput.trim();
            } else {
              const bytes = await readArchive(sourceArchivePath);
              verifyWorkerArchive(helperImage, bytes, origMeta.backup_sha256);
              restoreOutput = runBinary(restoreArgs, bytes).toString().trim();
            }
            let restoreReceipt;
            try { restoreReceipt = JSON.parse(restoreOutput); } catch { throw new Error("worker opensandbox staged restore returned invalid receipt"); }
            if (restoreReceipt?.restored !== true || !Number.isSafeInteger(restoreReceipt.sqlite_verified) || restoreReceipt.sqlite_verified < 0) {
              throw new Error("worker opensandbox staged restore verification failed");
            }
          } else {
            throw new Error("worker opensandbox rollback backup receipt invalid");
          }
        }
      } else {
        const existingBackup = await readNonSymlink(backupMetaPath, "utf8").then(JSON.parse).catch(error => {
          if (error.code === "ENOENT") return null;
          throw new Error("invalid worker opensandbox backup receipt");
        });
        if (existingBackup) {
          if (existingBackup.generation !== generation || existingBackup.binding_hash !== binding) {
            throw new Error("worker opensandbox backup binding mismatch");
          }
          if (existingBackup.kind === "capture_failed") {
            throw new Error("worker backup capture failed; resume rollback before a new upgrade");
          }
          if (existingBackup.kind === "unchanged") {
            if (existingBackup.opensandbox_image !== request.opensandboxImage) throw new Error("worker opensandbox backup binding mismatch");
          } else if (existingBackup.kind === "no_volume") {
            if (existingBackup.target_opensandbox_image !== request.opensandboxImage) throw new Error("worker opensandbox backup binding mismatch");
          } else if (existingBackup.kind === "fresh") {
            if (existingBackup.target_opensandbox_image !== request.opensandboxImage) throw new Error("worker opensandbox backup binding mismatch");
          } else {
            if (existingBackup.target_opensandbox_image !== request.opensandboxImage || !/^[a-f0-9]{64}$/.test(existingBackup.backup_sha256 ?? "")) {
              throw new Error("worker opensandbox backup binding mismatch");
            }
            if (typeof helperImage !== "string" || !helperImage) throw new Error("worker helper image unavailable");
            await verifyWorkerArchiveFile(helperImage, backupFilePath, existingBackup.backup_sha256);
          }
        } else if (metadata) {
          throw new Error("worker opensandbox backup receipt missing after preparation");
        } else if (beforeOpenSandbox && beforeOpenSandbox.Config?.Image && beforeOpenSandbox.Config.Image !== request.opensandboxImage) {
          if (osMounts.length === 1) {
            let captured;
            try { captured = await captureWorkerArchive(false, backupFilePath); } catch (error) {
              // Only a first, read-only capture can issue this receipt. It can
              // never authorize a candidate start, even on a same-generation retry.
              if (!metadata && stoppedSourceMatches() && workerConfigSourceBackup
                && workerConfigSourceBackup.meta.source_config_sha256 === request.sourceVolume.configSha256) {
                const receipt = {
                  kind: "capture_failed", reason: error.code === "ARCHIVE_TOO_LARGE" ? "over_limit" : "capture_error",
                  generation, binding_hash: binding, inventory_binding_hash: inventoryBindingHash,
                  source_identity: request.sourceVolume.identity, source_config_sha256: request.sourceVolume.configSha256,
                  previous_opensandbox_image: beforeOpenSandbox.Config.Image, volume_sha256: volumeDigest(),
                };
                await privateWrite(path.join(directory, "opensandbox-config-source.toml"), workerConfigSourceBackup.bytes);
                await privateWrite(path.join(directory, "opensandbox-config-backup.json"), JSON.stringify(workerConfigSourceBackup.meta));
                await privateWrite(backupMetaPath, JSON.stringify(receipt));
              }
              throw error;
            }
            const { bytes, backupSha, streamedToFile } = captured;
            if (!streamedToFile) await privateWrite(backupFilePath, bytes);
            await privateWrite(backupMetaPath, JSON.stringify({
              kind: "backup",
              generation, binding_hash: binding,
              previous_opensandbox_image: beforeOpenSandbox.Config.Image,
              target_opensandbox_image: request.opensandboxImage,
              backup_sha256: backupSha,
            }));
          } else if (declaresDataVolume) {
            throw new Error("worker opensandbox durable storage mount unavailable");
          } else {
            await privateWrite(backupMetaPath, JSON.stringify({
              kind: "no_volume",
              generation, binding_hash: binding,
              previous_opensandbox_image: beforeOpenSandbox.Config.Image,
              target_opensandbox_image: request.opensandboxImage,
            }));
          }
        } else if (beforeOpenSandbox && beforeOpenSandbox.Config?.Image === request.opensandboxImage) {
          await privateWrite(backupMetaPath, JSON.stringify({
            kind: "unchanged",
            generation, binding_hash: binding,
            opensandbox_image: request.opensandboxImage,
          }));
        } else {
          await privateWrite(backupMetaPath, JSON.stringify({
            kind: "fresh",
            generation, binding_hash: binding,
            target_opensandbox_image: request.opensandboxImage,
          }));
        }
      }
    }
    // The maintenance host has already fenced this Worker. A cold pull can fail,
    // so persist both rollback receipts before fetching either candidate (#1695).
    if (workerConfigSourceBackup) {
      await privateWrite(path.join(directory, "opensandbox-config-source.toml"), workerConfigSourceBackup.bytes);
      await privateWrite(path.join(directory, "opensandbox-config-backup.json"), JSON.stringify(workerConfigSourceBackup.meta));
    }
    if (node.kind === "worker" && !restoringWorker) await ensureWorkerImages();
    // Compose performs interpolation even in JSON. Escape every dollar so credentials stay literal.
    for (const service of Object.values(overlay.services)) {
      if (service.environment) {
        service.environment = Object.fromEntries(Object.entries(service.environment).map(([key, value]) => [key, value.replaceAll("$", () => "$$")]));
      }
    }
    if (node.kind === "worker") {
      await privateWrite(path.join(directory, "worker-register.mjs"), request.workerScript);
      await privateWrite(path.join(directory, "worker-register-contract.mjs"), request.workerContract);
      if (rewrittenOpensandboxConfig !== null) {
        await privateWrite(path.join(directory, "opensandbox-config.toml"), rewrittenOpensandboxConfig);
      }
    }
    if (captureFailureRestore) await privateWrite(restoreIntentPath, JSON.stringify(captureFailureRestore));
    await privateWrite(overlayPath, JSON.stringify(overlay));
    metadata = { ...evidence, request_hash: requestHash };
    await privateWrite(metadataPath, JSON.stringify(metadata));
    const target = [...base, "--file", overlayPath];
    await run([...target, "config", "--quiet"]);
    if (node.kind === "worker" && request.opensandboxImage && existing.services["opensandbox-resource-preflight"]) {
      await run([...target, "up", "--force-recreate", "--no-deps", "--exit-code-from", "opensandbox-resource-preflight", "opensandbox-resource-preflight"]);
    }
    // Worker-agent may restart while preparing; opensandbox health and inspected byte/env identity establish readiness.
    await run([...target, "up", "--detach", "--wait", "--force-recreate", "--no-deps", ...services]);
  }
  if (!metadata) throw new Error("node has no prepared generation");
  const rows = await containers([...base, "--file", overlayPath]);
  const verified = await verifyPrepared(rows);
  if (captureFailureRestore) {
    if (volumeBinding(rows) !== captureFailureRestore.volume) throw new Error("restored worker volume changed");
    const server = rows.find(row => row.Config.Labels["com.docker.compose.service"] === "opensandbox");
    if (!server?.Config?.Env?.includes(`DEEPSONAR_ROLLBACK_GENERATION=${generation}`)) throw new Error("rollback generation missing");
    await recordRestored(captureFailureRestore, serviceIdentity(rows));
  }
  return verified;

  async function verifyPrepared(rows) {
    if (rows.length !== services.length || new Set(rows.map(row => row.Config.Labels["com.docker.compose.service"])).size !== services.length) throw new Error("prepared generation is missing a service container");
    for (const row of rows) {
      const service = row.Config.Labels["com.docker.compose.service"];
      if (!row.State?.Running && !(node.kind === "worker" && service === "worker-agent" && row.State?.Restarting)) throw new Error("prepared service is not running");
      if (node.kind === "worker" && service === "opensandbox") {
        if (metadata.opensandbox_image && row.Config.Image !== metadata.opensandbox_image) {
          throw new Error("running worker opensandbox image mismatch");
        }
        if (metadata.opensandbox_config_sha256) {
          const configSource = path.join(directory, "opensandbox-config.toml");
          if (!row.Mounts?.some(mount => mount.Type === "bind" && mount.Source === configSource && mount.Destination === "/etc/opensandbox/config.toml" && mount.RW === false)
            || sha(await fs.readFile(configSource)) !== metadata.opensandbox_config_sha256) {
            throw new Error("running worker opensandbox config bytes or readonly mount mismatch");
          }
        }
        continue;
      }
      const env = Object.fromEntries((row.Config.Env ?? []).map(line => { const at = line.indexOf("="); return [line.slice(0, at), line.slice(at + 1)]; }));
      if (env.DEEPSONAR_VERSION !== metadata.version || env[node.kind === "worker" ? "DEEPSONAR_DEPLOYMENT_GENERATION" : "DEEPSONAR_UPGRADE_GENERATION"] !== generation) throw new Error("running service version or generation mismatch");
      if (node.kind === "worker") {
        if (sha(env.DEEPSONAR_WORKER_GENERATION_TOKEN ?? "") !== metadata.token_sha256) throw new Error("worker enrollment token hash mismatch");
        for (const [filename, expected] of [["worker-register.mjs", metadata.script_sha256], ["worker-register-contract.mjs", metadata.contract_sha256]]) {
          const source = path.join(directory, filename);
          if (!row.Mounts?.some(mount => mount.Type === "bind" && mount.Source === source && mount.Destination === `/agent/${filename}` && mount.RW === false) || sha(await fs.readFile(source)) !== expected) throw new Error("running worker script bytes or readonly mount mismatch");
        }
      } else if (row.Config.Image !== metadata.images[service] || sha(env.DATABASE_URL ?? "") !== metadata.database_sha256 || env.DEEPSONAR_RUNTIME_ROLE !== metadata.runtime_role) throw new Error("running control service candidate identity mismatch");
    }
    const evidence = Object.fromEntries(["node_id", "kind", "generation", "version", "binding_hash", "inventory_binding_hash", "script_sha256", "contract_sha256", "token_sha256", "opensandbox_image", "opensandbox_execd_image", "opensandbox_egress_image", "opensandbox_config_sha256", "previous_opensandbox_execd_image", "previous_opensandbox_egress_image", "opensandbox_config_source_sha256", "database_sha256", "runtime_role", "images"].filter(key => Object.hasOwn(metadata, key)).map(key => [key, metadata[key]]));
    evidence.services = services;
    if (node.kind === "control") {
      const scheduler = rows.find(row => row.Config.Labels["com.docker.compose.service"] === "scheduler");
      const health = JSON.parse(await run(["exec", scheduler.Id, "node", "-e", "fetch('http://127.0.0.1:'+(process.env.SCHEDULER_PORT||'3100')+'/health').then(async r=>{if(!r.ok)process.exit(1);console.log(await r.text())}).catch(()=>process.exit(1))"]));
      evidence.health = Object.fromEntries(["version", "schema_version", "deployment_generation", "generation", "runtime_role", "maintenance", "maintenance_ready", "upgrade_phase", "upgrade_generation", "upgrade_runtime_role", "upgrade_target_version", "phase", "ready"].filter(key => Object.hasOwn(health, key)).map(key => [key, health[key]]));
    }
    return evidence;
  }
}

// Neither credentials nor executable module text appear in SSH argv.
export const NODE_ACTOR_BOOTSTRAP = "let s='';process.stdin.setEncoding('utf8');process.stdin.on('data',c=>s+=c);process.stdin.on('end',async()=>{try{const p=JSON.parse(s);const c=await import('node:crypto');if(c.createHash('sha256').update(p.module).digest('hex')!==p.module_sha256)throw Error();const m=await import('data:text/javascript;base64,'+Buffer.from(p.module).toString('base64'));console.log(JSON.stringify(await m.execute(p.request)))}catch{console.error('managed node action failed');process.exit(1)}})";

export function createManagedNodeRunner({ inventory, registeredWorkerIds, transport, sshOptions = {} }) {
  if (!Array.isArray(registeredWorkerIds)) throw new Error("registered remote worker IDs are required to bind the inventory");
  const { nodes, bindingHash } = validateNodeInventory(inventory, registeredWorkerIds);
  const module = [
    "import {createHash} from 'node:crypto';",
    "const SHA256_RE = /^[a-f0-9]{64}$/;",
    "const OPENSANDBOX_CONFIG_MAX_BYTES = 1024 * 1024;",
    "const sha256 = value => createHash('sha256').update(value).digest('hex');",
    `const OFFICIAL_OPENSANDBOX_SERVER_RE = ${OFFICIAL_OPENSANDBOX_SERVER_RE.toString()};`,
    `const isOfficialOpenSandboxServerImage = ${isOfficialOpenSandboxServerImage.toString()};`,
    `const OFFICIAL_OPENSANDBOX_EXECD_RE = ${OFFICIAL_OPENSANDBOX_EXECD_RE.toString()};`,
    `const isOfficialOpenSandboxExecdImage = ${isOfficialOpenSandboxExecdImage.toString()};`,
    `const OFFICIAL_OPENSANDBOX_EGRESS_RE = ${OFFICIAL_OPENSANDBOX_EGRESS_RE.toString()};`,
    `const isOfficialOpenSandboxEgressImage = ${isOfficialOpenSandboxEgressImage.toString()};`,
    `const parseTomlSectionImage = ${parseTomlSectionImage.toString()};`,
    `const rewriteTomlSectionImage = ${rewriteTomlSectionImage.toString()};`,
    `const parseOpenSandboxExecdImageFromToml = ${parseOpenSandboxExecdImageFromToml.toString()};`,
    `const parseOpenSandboxEgressImageFromToml = ${parseOpenSandboxEgressImageFromToml.toString()};`,
    `const rewriteOpenSandboxExecdImageInToml = ${rewriteOpenSandboxExecdImageInToml.toString()};`,
    `const rewriteOpenSandboxEgressImageInToml = ${rewriteOpenSandboxEgressImageInToml.toString()};`,
    `const rewriteOpenSandboxConfigImagesInToml = ${rewriteOpenSandboxConfigImagesInToml.toString()};`,
    `const EGRESS_CONFIG_CHECK_PY = ${JSON.stringify(EGRESS_CONFIG_CHECK_PY)};`,
    `const parseLiveOpenSandboxConfigOutput = ${parseLiveOpenSandboxConfigOutput.toString()};`,
    `const STAGED_RESTORE_PY = ${JSON.stringify(STAGED_RESTORE_PY)};`,
    `const validateNodeInventory = ${validateNodeInventory.toString()};`,
    `export const execute = ${remoteNodeAction.toString()};`,
  ].join("\n");
  const module_sha256 = createHash("sha256").update(module).digest("hex");
  const sshArgs = [];
  if (Object.keys(sshOptions).some(key => !["port", "identityFile", "knownHostsFile", "isolatedConfig"].includes(key))) throw new Error("invalid SSH transport option");
  if (sshOptions.isolatedConfig !== undefined && typeof sshOptions.isolatedConfig !== "boolean") throw new Error("invalid SSH isolation option");
  if (sshOptions.isolatedConfig) sshArgs.push("-F", "/dev/null");
  if (sshOptions.port !== undefined) {
    if (!Number.isInteger(sshOptions.port) || sshOptions.port < 1 || sshOptions.port > 65535) throw new Error("invalid SSH port");
    sshArgs.push("-p", String(sshOptions.port));
  }
  for (const key of ["identityFile", "knownHostsFile"]) if (sshOptions[key] !== undefined && (typeof sshOptions[key] !== "string" || !/^\/[A-Za-z0-9._/-]+$/.test(sshOptions[key]))) throw new Error("invalid SSH file path");
  if (sshOptions.identityFile) sshArgs.push("-i", sshOptions.identityFile, "-o", "IdentitiesOnly=yes");
  if (sshOptions.knownHostsFile) sshArgs.push("-o", `UserKnownHostsFile=${sshOptions.knownHostsFile}`);
  const send = transport ?? (async ({ node, envelope }) => new Promise((resolve, reject) => {
    const child = execFile("ssh", [...sshArgs, "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "--", node.ssh_host,
      `node -e '${NODE_ACTOR_BOOTSTRAP.replaceAll("'", "'\\''")}'`], { timeout: 240_000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) return reject(new Error(`managed node ${node.id} SSH action failed; no target expansion attempted`));
      try { resolve(JSON.parse(stdout)); } catch { reject(new Error(`managed node ${node.id} returned invalid evidence`)); }
    });
    child.stdin.end(JSON.stringify(envelope));
  }));
  async function invoke(action, input, expectedKind) {
    const node = nodes.find(node => node.id === input.id);
    if (!node || (expectedKind && node.kind !== expectedKind)) throw new Error("node is absent from the bound inventory or has the wrong kind");
    const result = await send({ node, envelope: { module, module_sha256, request: { ...input, node, inventoryBindingHash: bindingHash, action } } });
    if (!result || result.node_id !== node.id || result.kind !== node.kind || result.generation !== input.generation ||
      result.inventory_binding_hash !== bindingHash || result.binding_hash !== createHash("sha256").update(JSON.stringify(node)).digest("hex") ||
      (action === "prepare" && result.version !== input.version) || (action === "fence" && result.stopped !== true)) throw new Error("managed node returned evidence for another target or generation");
    return result;
  }
  return { bindingHash, nodes,
    prepareWorker: input => invoke("prepare", input, "worker"),
    prepareControl: input => invoke("prepare", input, "control"),
    inspectSource: input => invoke("inspect-source", input, "worker"),
    prepullWorkerImages: input => invoke("prepull-images", input, "worker"),
    inspect: input => invoke("inspect", input),
    fence: input => invoke("fence", input),
  };
}
