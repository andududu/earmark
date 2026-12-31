import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
if (process.platform === 'darwin') {
    const root = path.dirname(createRequire(import.meta.url).resolve('node-pty/package.json'));
    const helper = path.join(root, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper');
    if (fs.existsSync(helper))
        fs.chmodSync(helper, fs.statSync(helper).mode | 0o111);
}
