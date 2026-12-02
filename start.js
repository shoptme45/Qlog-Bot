// Self-healing launcher for panel hosts such as Wispbyte. Set the JS_FILE startup variable to start.js.
// The panel's own `git pull` aborts whenever files on the server drift from GitHub (hand-uploaded files,
// npm rewriting package.json, ...). This resyncs every TRACKED file to the remote branch, then starts the bot.
// Untracked/ignored files (.env, data/, node_modules) are never touched. Set AUTO_UPDATE=0 to skip syncing.
const { execFileSync, execSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const root = __dirname;
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
const pkgHash = () => {
  try { return crypto.createHash('sha1').update(fs.readFileSync(path.join(root, 'package.json'))).digest('hex'); } catch { return ''; }
};

if (fs.existsSync(path.join(root, '.git')) && process.env.AUTO_UPDATE !== '0') {
  try {
    let branch = process.env.GIT_BRANCH || git('rev-parse', '--abbrev-ref', 'HEAD');
    if (!branch || branch === 'HEAD') branch = 'main';
    const before = git('rev-parse', '--short', 'HEAD');
    const pkgBefore = pkgHash();
    git('fetch', '--quiet', 'origin', branch);
    git('reset', '--hard', 'FETCH_HEAD');
    const after = git('rev-parse', '--short', 'HEAD');
    console.log(`[start] code ${before === after ? 'already at' : `synced ${before} ->`} ${after} (${branch})`);
    if (pkgHash() !== pkgBefore || !fs.existsSync(path.join(root, 'node_modules'))) {
      console.log('[start] dependencies changed, running npm install');
      execSync('npm install --no-audit --no-fund', { cwd: root, stdio: 'inherit' });
    }
  } catch (err) {
    console.error(`[start] auto-update skipped: ${String(err.message || err).split('\n')[0]}`);
  }
}

require('./src/index.js');
