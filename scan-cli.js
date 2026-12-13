// Updates one account's token ledger: gjs -m scan-cli.js <config dir name, e.g. .claude>
// Run by the extension in its own process, see scanInSubprocess in tokens.js.
import GLib from 'gi://GLib';
import System from 'system';

import {scanAccount} from './tokens.js';

const [dirName] = System.programArgs;
if (!dirName || !/^\.claude(-[\w.-]+)?$/.test(dirName)) {
    printerr('usage: gjs -m scan-cli.js <.claude or .claude-NAME>');
    System.exit(2);
}

const loop = new GLib.MainLoop(null, false);
let status = 0;
scanAccount(dirName).catch(e => {
    printerr(`${dirName}: ${e.message}`);
    status = 1;
}).finally(() => loop.quit());
loop.run();
System.exit(status);
