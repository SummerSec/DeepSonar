import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createManagedNodeRunner, validateNodeInventory} from './platform-upgrade-nodes.mjs';
const hash = text => createHash('sha256').update(text).digest('hex');
export async function loadManagedInventory(path) {
  if (!path) return {nodes: []};
  const raw = JSON.parse(await readFile(path, 'utf8'));
  return {nodes: validateNodeInventory(raw).nodes};
}
export function maintenanceNodes({inventory, registeredWorkerIds, transport, run, commandEnv, sshOptions}) {
  const runner = createManagedNodeRunner({inventory, registeredWorkerIds, transport, sshOptions});
  return {
    bindingHash: runner.bindingHash,
    async fence(generation) {for (const node of runner.nodes) await runner.fence({id: node.id, generation});},
    async inspectSources({generation, opensandboxImage}) {
      const results = {};
      for (const node of runner.nodes) {
        if (node.kind === 'worker') {
          try {
            results[node.id] = await runner.inspectSource({id: node.id, generation, opensandboxImage});
          } catch (error) {
            if (!opensandboxImage) throw error;
            throw new Error(`Worker ${node.id} preflight failed before drain. Check SSH, source configuration, cached helper and the 64 MiB compressed backup limit.`);
          }
        }
      }
      return results;
    },
    async prepullWorkerImages({generation, opensandboxImage, opensandboxExecdImage, opensandboxEgressImage}) {
      const results = {};
      for (const node of runner.nodes) {
        if (node.kind === 'worker') {
          results[node.id] = await runner.prepullWorkerImages({
            id: node.id,
            generation,
            ...(opensandboxImage ? {opensandboxImage} : {}),
            ...(opensandboxExecdImage ? {opensandboxExecdImage} : {}),
            ...(opensandboxEgressImage ? {opensandboxEgressImage} : {}),
          });
        }
      }
      return results;
    },
    async prepare({
      generation, target, values, saved,
      opensandboxImage, opensandboxImagesByNode,
      opensandboxExecdImage, opensandboxExecdImagesByNode,
      opensandboxEgressImage, opensandboxEgressImagesByNode,
      expectedSourceOpensandboxExecdImagesByNode,
      expectedSourceOpensandboxEgressImagesByNode,
      expectedSourceOpensandboxConfigSha256sByNode,
      restoreOpensandboxBackupFromGeneration,
      restoreOpensandboxBackupByNode,
      restoreOpensandboxConfigFromGeneration,
    }) {
      let workerScript, workerContract;
      if (runner.nodes.some(node => node.kind === 'worker')) {
        const output = run(['run', '--rm', '--network=none', '--read-only', '--entrypoint=node', values.DEEPSONAR_SCHEDULER_IMAGE, '-e', "const fs=require('fs');console.log(JSON.stringify({script:fs.readFileSync('/app/deploy/worker-register.mjs','utf8'),contract:fs.readFileSync('/app/deploy/worker-register-contract.mjs','utf8')}))"], undefined, commandEnv);
        ({script: workerScript, contract: workerContract} = JSON.parse(output.toString()));
        if (typeof workerScript !== 'string' || typeof workerContract !== 'string') throw new Error('target worker scripts unavailable');
      }
      for (const node of runner.nodes) {
        const common = {id: node.id, generation, version: target.version};
        if (node.kind === 'worker') {
          const nodeOsImage = opensandboxImagesByNode?.[node.id] ?? opensandboxImage;
          const nodeExecdImage = opensandboxExecdImagesByNode?.[node.id] ?? opensandboxExecdImage;
          const nodeEgressImage = opensandboxEgressImagesByNode?.[node.id] ?? opensandboxEgressImage;
          const expectedSrcExecd = expectedSourceOpensandboxExecdImagesByNode?.[node.id];
          const expectedSrcEgress = expectedSourceOpensandboxEgressImagesByNode?.[node.id];
          const expectedSrcCfgSha = expectedSourceOpensandboxConfigSha256sByNode?.[node.id];
          const restoreBackupGen = restoreOpensandboxBackupByNode ? restoreOpensandboxBackupByNode[node.id] : restoreOpensandboxBackupFromGeneration;
          const identity = saved.opensandbox?.workerSourceVolumes?.[node.id];
          await runner.prepareWorker({...common, generationToken: saved.workerToken,
            ...(identity ? {sourceVolume: { identity, configSha256: saved.opensandbox.workerSourceConfigSha256s[node.id] }} : {}),
            workerScript, workerContract, workerScriptSha256: hash(workerScript), workerContractSha256: hash(workerContract),
            ...(nodeOsImage ? {opensandboxImage: nodeOsImage} : {}),
            ...(nodeExecdImage ? {opensandboxExecdImage: nodeExecdImage} : {}),
            ...(nodeEgressImage ? {opensandboxEgressImage: nodeEgressImage} : {}),
            ...(expectedSrcExecd ? {expectedSourceOpensandboxExecdImage: expectedSrcExecd} : {}),
            ...(expectedSrcEgress ? {expectedSourceOpensandboxEgressImage: expectedSrcEgress} : {}),
            ...(expectedSrcCfgSha ? {expectedSourceOpensandboxConfigSha256: expectedSrcCfgSha} : {}),
            ...(restoreBackupGen ? {restoreOpensandboxBackupFromGeneration: restoreBackupGen} : {}),
            ...(restoreOpensandboxConfigFromGeneration ? {restoreOpensandboxConfigFromGeneration} : {})});
        } else {
          await runner.prepareControl({...common, images: {scheduler: values.DEEPSONAR_SCHEDULER_IMAGE, web: values.DEEPSONAR_WEB_IMAGE, 'image-admission': values.DEEPSONAR_IMAGE_ADMISSION_IMAGE},
            runtimeRole: saved.runtime.role, databaseIdentity: {...saved.runtime, database: saved.candidateDatabase}});
        }
      }
    },
    async verify({generation, target, active}) {
      const evidence = [];
      for (const node of runner.nodes) {
        const result = await runner.inspect({id: node.id, generation});
        if (result.version !== target.version) throw new Error('managed node target version mismatch');
        if (node.kind === 'control') {
          if (active ? result.health?.ready !== true : result.health?.maintenance_ready !== true || result.health?.maintenance !== true || result.health?.upgrade_generation !== generation) throw new Error('managed control node is not ready in the expected phase');
        }
        evidence.push(result);
      }
      return evidence;
    },
  };
}
