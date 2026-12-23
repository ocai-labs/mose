export type DockerRun = (
  args: string[],
  input?: string,
) => Promise<{ code: number | null; stdout: string; stderr: string }>;
export const LAN_BLOCK_IMAGE: string;
export const dockerRun: DockerRun;
/** The Linux bridge of a Docker network from `{{.Id}}|{{index .Options "com.docker.network.bridge.name"}}`. */
export function bridgeName(inspect: string): string;
/** TCP port of the default-off LM Studio exception (Docker host only). */
export const LM_STUDIO_PORT: number;
/**
 * Blocks LAN, private addresses and the Docker host for these Docker networks; throws unless every rule is in place.
 * `lmStudioOnDockerHost` (default false, unused for now): also let them reach LM Studio on the Docker host, port 1234.
 */
export function applyLanBlock(
  networks: string[],
  run?: DockerRun,
  options?: { lmStudioOnDockerHost?: boolean },
): Promise<string[]>;
/** Takes those rules out again (tests). */
export function removeLanBlock(networks: string[], run?: DockerRun): Promise<string[]>;
