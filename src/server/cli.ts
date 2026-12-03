import { AuthService, rotateSigningKey } from './auth/AuthService';
import { readServerConfig } from './config';

/**
 * Maintenance commands, run inside the container:
 *   docker exec arzeno arzeno-server reset-password   removes the account; restart to get a new one-time password
 *   docker exec arzeno arzeno-server rotate-keys      new signing key: every device must sign in again
 *   docker exec arzeno arzeno-server print-config     the settings read from the environment
 * Restart the container afterwards (docker restart arzeno): the running server keeps its state in memory.
 */
function main(): number {
  const command = process.argv[2] || '';
  const config = readServerConfig();
  switch (command) {
    case 'reset-password': {
      new AuthService(config.dataDir, { accessTokenMinutes: config.accessTokenMinutes, sessionDays: config.sessionDays }).resetAccount();
      process.stdout.write('The account was removed and every session ended.\nRestart the container now; its log will show a new one-time password.\n');
      return 0;
    }
    case 'rotate-keys':
      rotateSigningKey(config.dataDir);
      process.stdout.write('New signing key written. Restart the container; every device will have to sign in again.\n');
      return 0;
    case 'print-config':
      process.stdout.write(`${JSON.stringify({ ...config, secretKeyFile: config.secretKeyFile ? '(set)' : undefined }, null, 2)}\n`);
      return 0;
    default:
      process.stdout.write('Usage: arzeno-server reset-password | rotate-keys | print-config\n');
      return command ? 1 : 0;
  }
}

process.exit(main());
