import { readFile } from 'node:fs/promises';
const dist = new URL('../dist/', import.meta.url);
const assets = new Map();

export async function readOptional(url) {
  try {
    return JSON.parse(await readFile(url, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function readAsset(path) {
  if (!assets.has(path)) assets.set(path, readOptional(new URL('.' + path, dist)));
  return assets.get(path);
}

export async function requiredAsset(path) {
  const value = await readAsset(path);
  if (value == null) throw new Error('Missing race data: ' + path);
  return value;
}
