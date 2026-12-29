'use strict';

const childProcess = require('node:child_process');

module.exports = class Util {

  static async exec(command, { args = [], input } = {}) {
    // Only fixed commands are used here. Pass paths separately and keys via stdin.
    const [file, ...flags] = command.split(' ');
    return new Promise((resolve, reject) => {
      // Neither stderr nor the original error is safe to log or return.
      let inputFailed = false;
      const child = childProcess.execFile(file, [...flags, ...args], (error, stdout) => {
        if (error || inputFailed) return reject(new Error('VPN command failed'));
        return resolve(stdout.trim());
      });
      child.stdin.on('error', () => {
        inputFailed = true;
      });
      child.stdin.end(input);
    });
  }

  static async generateKeys() {
    const privateKey = await Util.exec('wg genkey');
    const publicKey = await Util.exec('wg pubkey', { input: `${privateKey}\n` });
    return { privateKey, publicKey };
  }

  static async syncConfig(input) {
    // wg needs a reopenable file descriptor. The pipe converts Node's socket
    // into a Linux pipe. The script is constant and contains no config data.
    return Util.exec('bash', {
      args: ['-o', 'pipefail', '-c', 'cat | wg syncconf wg0 /dev/stdin'],
      input: `${input}\n`,
    });
  }

};
