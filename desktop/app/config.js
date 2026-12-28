import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import toml from './smol-toml.cjs';

export const name = 'JLab Desktop';
export const usage = 'Usage: jlab-desktop [--config PATH | --url-stdin [--local-root PATH]] [--help] [--version]';

export function paths(platform = process.platform, env = process.env, home = homedir()) {
  const xdg = (key, fallback) => join(isAbsolute(env[key] || '') ? env[key] : join(home, fallback), 'jlab-desktop');
  const mac = join(home, 'Library', 'Application Support', name);
  return {
    config: join(platform === 'darwin' ? mac : xdg('XDG_CONFIG_HOME', '.config'), 'config.toml'),
    state: join(platform === 'darwin' ? mac : xdg('XDG_STATE_HOME', '.local/state'), 'window.json'),
  };
}

export function options(args) {
  try {
    const { values } = parseArgs({ args, options: {
      config: { type: 'string' },
      'url-stdin': { type: 'boolean' }, 'local-root': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    } });
    if (values.config === '' || (values.config && values['url-stdin'])) throw new Error();
    if (values['local-root'] !== undefined && (!values['url-stdin'] || !validLocalRoot(values['local-root']))) {
      throw new Error();
    }
    return values;
  } catch {
    throw new Error(usage);
  }
}

export function webURL(value) {
  const url = typeof value === 'string' && URL.parse(value);
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Expected an HTTP(S) URL without embedded credentials.');
  }
  return url;
}

export function hasCredentials(url) {
  return [...url.searchParams.keys()].some(key => /^(access_token|password|token)$/i.test(key)) ||
    /(?:^#|[?&])(?:access_token|password|token)=/i.test(url.hash);
}

export function connection(value, fromStdin = false) {
  const url = webURL(value);
  const tokens = url.searchParams.getAll('token');
  const token = tokens[0];
  if (tokens.length && (!fromStdin || tokens.length !== 1 || !token || /[^\x21-\x7e]/.test(token))) {
    throw new Error('Supply a single valid token through --url-stdin or use the Jupyter login page.');
  }
  if (token) url.searchParams.delete('token');
  if (hasCredentials(url)) throw new Error('Remove credentials from the URL and use the Jupyter login page.');
  return { url, token };
}

export function isLoopback(url) {
  return ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
}

function validLocalRoot(path) {
  return isAbsolute(path) && !path.includes('\0');
}

// jlab url prints the URL followed by a separate "Root: ..." line.
export async function readURL(stream) {
  let text = '';
  stream.setEncoding('utf8');
  for await (const chunk of stream) {
    text += chunk;
    if (text.length > 65536) throw new Error('URL input is too long.');
    const firstLine = text.indexOf('\n');
    if (firstLine >= 0 && (stream.isTTY || text.includes('\n', firstLine + 1))) break;
  }
  const [address, rootLine] = text.split('\n', 2);
  const target = connection(address.trim(), true);
  const root = rootLine?.startsWith('Root: ') && rootLine.slice(6).replace(/\r$/, '');
  if (isLoopback(target.url) && root && validLocalRoot(root)) target.localRoot = root;
  return target;
}

const defaults = {
  server: {
    url: 'http://127.0.0.1:8888/lab', startup_timeout: 30, shutdown_timeout: 10,
    command: [], cwd: '', local_root: '',
  },
  window: { width: 1440, height: 900, remember_size: true, remember_position: true },
  browser: { spellcheck: false, devtools: false, open_local_html: true, auth_origins: [] },
};

export function parseConfig(text, path, override, localRoot) {
  let input;
  try {
    input = toml.parse(text);
  } catch {
    // TOML errors can include source lines containing credentials.
    throw new Error('Invalid desktop TOML. Check the syntax of the configuration file.');
  }
  const config = structuredClone(defaults);
  for (const [section, entries] of Object.entries(input)) {
    if (!Object.hasOwn(config, section) || typeof entries !== 'object' || Array.isArray(entries)) {
      throw new Error('Expected [server], [window] or [browser] configuration sections.');
    }
    for (const [key, value] of Object.entries(entries)) {
      if (!Object.hasOwn(config[section], key)) throw new Error('Unknown option in [' + section + '].');
      const initial = defaults[section][key];
      if (typeof value !== typeof initial ||
          (typeof initial === 'number' && (!Number.isSafeInteger(value) || value < 1 || value > 65535)) ||
          (Array.isArray(initial) && (!Array.isArray(value) || value.some(v => typeof v !== 'string' || v.includes('\0'))))) {
        throw new Error('Invalid value for ' + section + '.' + key + '.');
      }
      config[section][key] = value;
    }
  }
  const { server, browser } = config;
  const target = connection(server.url);
  if (server.command.some(arg => /(?:^|[.-])(?:token|password)(?:=|$)|^JUPYTER_TOKEN=|[?&]token=/i.test(arg))) {
    throw new Error('Remove authentication arguments from server.command.');
  }
  if (server.command.length && !server.command[0]) throw new Error('Provide a server executable.');
  if (server.cwd) server.cwd = resolve(dirname(path), server.cwd);
  if (server.local_root && !validLocalRoot(server.local_root)) {
    throw new Error('Use an absolute path for server.local_root.');
  }
  browser.auth_origins = browser.auth_origins.map(value => {
    const url = webURL(value);
    if (url.pathname !== '/' || url.search || url.hash) throw new Error('Use origins without paths in browser.auth_origins.');
    return url.origin;
  });
  // Match an explicit input URL only with a root supplied alongside it.
  if (override) {
    server.command = [];
    server.local_root = localRoot || override.localRoot || '';
  }
  if (!isLoopback((override || target).url)) server.local_root = '';
  return { ...config, target: override || target };
}

export async function loadConfig(args) {
  const path = args.config || paths().config;
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (args.config || error.code !== 'ENOENT') throw new Error('Unable to read desktop configuration at ' + path);
    text = '';
  }
  return parseConfig(text, path, args['url-stdin'] ? await readURL(process.stdin) : undefined, args['local-root']);
}
