// 仅用于调度与租约测试，替代外部宿主的容器回执。
export async function inspectDockerSecurity(this: { id: string }) {
  return {
    Name: `/sandbox-${this.id}`, State: { Running: true }, AppArmorProfile: "docker-default",
    HostConfig: { Privileged: false, CapDrop: ["ALL"], CapAdd: [], SecurityOpt: ["no-new-privileges:true"] },
  };
}
