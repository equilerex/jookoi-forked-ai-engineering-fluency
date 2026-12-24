// One command to install, build, start and update the web app with its attention feed on a computer.
// Needs only Node. Run `node web/setup.js --help` for the other commands.

const { execFileSync, spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HELP = `node web/setup.js                  install, build, start, open the page. Run it again after an update
node web/setup.js --start          start in the background, unless it already runs
node web/setup.js --stop           stop
node web/setup.js --autostart      also start when you sign in to Windows
node web/setup.js --no-autostart   undo that

Another port: node web/setup.js --port 4000 (add it to every command)`;

const WEB = __dirname;
const EXTENSION = path.join(WEB, '..', 'vscode-extension');
const DIST = path.join(WEB, 'dist');
const isWindows = process.platform === 'win32';
const args = process.argv.slice(2);
const has = name => args.includes(name);
const port = Number(has('--port') ? args[args.indexOf('--port') + 1] : process.env.PORT || 3333);
const page = `http://localhost:${port}/attention`;

/** A problem the person can solve. Shown without a stack trace. */
class SetupError extends Error {}

function run(title, command, folder) {
    console.log(`\n${title}`);
    // npx is a script on Windows and needs a shell. The commands are fixed texts. CI keeps pnpm from asking questions.
    const { status } = spawnSync(command, { cwd: folder, shell: true, stdio: 'inherit', env: { ...process.env, CI: 'true' } });
    if (status !== 0) { throw new SetupError(`This step failed: ${title}\nThe lines above say why. Behind a company proxy, npm needs its own proxy or registry setting.`); }
}

function install(folder) {
    const read = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n') : '';
    // pnpm keeps a copy of the lock file it installed from.
    if (read(path.join(folder, 'node_modules', '.pnpm', 'lock.yaml')) === read(path.join(folder, 'pnpm-lock.yaml'))) { return; }
    const { packageManager } = JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8'));
    run(`Installing packages in ${path.basename(folder)}`, `npx --yes ${packageManager.split('+')[0]} install --frozen-lockfile`, folder);
}

async function ask(pathname) {
    const response = await fetch(`http://127.0.0.1:${port}${pathname}`, { signal: AbortSignal.timeout(3000) });
    return response.ok ? response.json() : undefined;
}

/** The feed on this port, or undefined when nothing listens there. */
async function findServer() {
    let server;
    try {
        server = await ask('/api/attention/server');
    } catch (error) {
        if (error.cause?.code === 'ECONNREFUSED') { return undefined; }
    }
    if (!server?.pid) { throw new SetupError(`Port ${port} is used by another program, or by a version of the feed from before this command. Close it, or choose another port with --port.`); }
    return server;
}

async function waitFor(isDone, seconds) {
    for (const end = Date.now() + seconds * 1000; Date.now() < end;) {
        // A server that is just starting or stopping can break off a connection.
        if (await isDone().catch(() => false)) { return true; }
        await new Promise(resolve => setTimeout(resolve, 300));
    }
    return false;
}

async function stop() {
    const server = await findServer();
    if (!server) { return false; }
    const { cards } = await ask('/api/attention/state');
    const waiting = cards.filter(card => card.reply?.queuedMessage || card.reply?.undeliveredMessage);
    if (waiting.length) { throw new SetupError(`A message is still waiting to be sent to "${waiting[0].title}" and would be lost. Send or cancel it on ${page} first.`); }
    process.kill(server.pid);
    if (!await waitFor(async () => !await findServer(), 10)) { throw new SetupError(`The server (process ${server.pid}) did not stop`); }
    return true;
}

/** Windows ends a background program together with the terminal or agent that started it. One started by WMI is independent. */
function spawnIndependently() {
    const script = `
        $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
        $result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $env:FEED_COMMAND; CurrentDirectory = $env:FEED_FOLDER; ProcessStartupInformation = $startup }
        exit $result.ReturnValue`;
    const command = `cmd.exe /c ""${process.execPath}" dist/server.js --port ${port} > dist\\server.log 2> dist\\server-errors.log"`;
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, FEED_COMMAND: command, FEED_FOLDER: WEB }, stdio: 'ignore', windowsHide: true, timeout: 30_000 });
}

function spawnDetached() {
    const log = name => fs.openSync(path.join(DIST, name), 'w');
    spawn(process.execPath, ['dist/server.js', '--port', String(port)], { cwd: WEB, detached: true, windowsHide: true, stdio: ['ignore', log('server.log'), log('server-errors.log')] }).unref();
}

async function start() {
    if (await findServer()) { return false; }
    if (!fs.existsSync(path.join(DIST, 'server.js'))) { throw new SetupError('Not built yet. Run: node web/setup.js'); }
    try {
        if (isWindows) { spawnIndependently(); } else { spawnDetached(); }
    } catch {
        // Some companies block PowerShell. The feed then runs until this terminal is closed.
        console.log('PowerShell is not available, so the feed may stop when this terminal closes.');
        spawnDetached();
    }
    if (!await waitFor(findServer, 30)) { throw new SetupError(`The feed did not start. See ${path.join(DIST, 'server-errors.log')}`); }
    return true;
}

function autostartFile() {
    if (!isWindows) { throw new SetupError('Autostart is only built for Windows'); }
    return path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'attention-feed.cmd');
}

function setAutostart(isOn) {
    const file = autostartFile();
    if (!isOn) { return fs.rmSync(file, { force: true }); }
    const quoted = text => `"${text.replaceAll('%', '%%')}"`;
    fs.writeFileSync(file, `@chcp 65001 >nul\r\n@${quoted(process.execPath)} ${quoted(__filename)} --start --port ${port}\r\n`);
}

function openPage() {
    const [command, ...rest] = isWindows ? ['explorer.exe', page] : process.platform === 'darwin' ? ['open', page] : ['xdg-open', page];
    spawn(command, rest, { detached: true, stdio: 'ignore' }).on('error', () => undefined).unref();
}

async function main() {
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major < 22 || (major === 22 && minor < 14)) { throw new SetupError(`Node 22.14 or newer is needed, this is ${process.versions.node}`); }
    if (!Number.isInteger(port) || port < 1 || port > 65535) { throw new SetupError('--port needs a number, for example --port 4000'); }
    const unknown = args.find((arg, index) => !['--help', '--start', '--stop', '--autostart', '--no-autostart', '--port', '--no-open'].includes(arg) && args[index - 1] !== '--port');
    if (has('--help') || unknown) {
        if (unknown) { console.log(`Unknown: ${unknown}\n`); process.exitCode = 1; }
        return console.log(HELP);
    }
    if (has('--stop')) { return console.log(await stop() ? 'Stopped' : 'It was not running'); }
    if (has('--autostart') || has('--no-autostart')) {
        setAutostart(has('--autostart'));
        return console.log(has('--autostart') ? `The feed starts when you sign in to Windows, through ${autostartFile()}` : 'The feed no longer starts by itself');
    }
    if (has('--start')) { return console.log(`${await start() ? 'Started' : 'Already running'}: ${page}`); }

    await findServer();
    install(EXTENSION);
    install(WEB);
    // The build in the extension folder is only made when it is missing, so an update has to renew it.
    run('Building the shared pages', 'node esbuild.js', EXTENSION);
    run('Building the web app', 'node esbuild.js --production', WEB);
    await stop();
    await start();
    const { canReplyToClaude, tools } = await ask('/api/attention/state');
    console.log(`\nReady: ${page}\nOnce per computer, choose "Turn on notifications" there.`);
    if (!canReplyToClaude && tools.some(({ tool, health }) => tool === 'claude' && health !== 'not-installed')) {
        console.log('To answer Claude Code from the page, also choose "Turn on answers". It adds two hooks to the Claude Code settings.');
    }
    if (isWindows && !fs.existsSync(autostartFile())) { console.log('\nTo start it with Windows: node web/setup.js --autostart'); }
    if (!has('--no-open')) { openPage(); }
}

main().catch(error => {
    console.error(error instanceof SetupError ? `\n${error.message}` : error);
    process.exitCode = 1;
});
