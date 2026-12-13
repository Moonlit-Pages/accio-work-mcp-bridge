import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { resolveBridgeHome, resolveDbPath } from '../src/config.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverEntry = path.join(projectRoot, 'src', 'server.js');
const nodeExecutable = process.execPath;
const bridgeHome = resolveBridgeHome();

export function buildConfig() {
  return {
    node: nodeExecutable,
    server: serverEntry,
    cwd: projectRoot,
    bridge_home: bridgeHome,
    db_path: resolveDbPath(),
    opencode: {
      mcp: {
        servers: {
          'accio-work-bridge': {
            type: 'local',
            command: [nodeExecutable, serverEntry],
            cwd: projectRoot,
            enabled: true,
            environment: {
              ACCIO_BRIDGE_HOME: bridgeHome
            }
          }
        }
      }
    },
    accio: {
      name: 'accio-work-bridge',
      type: 'local',
      enabled: true,
      command: [nodeExecutable],
      args: [serverEntry],
      environment: {
        ACCIO_BRIDGE_HOME: bridgeHome
      }
    }
  };
}

export function printConfig() {
  process.stdout.write(JSON.stringify(buildConfig(), null, 2) + '\n');
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedDirectly) {
  printConfig();
}
