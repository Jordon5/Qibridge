import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const directory = new URL('../../artifacts/browser/', import.meta.url);

export async function artifactPath(name) {
  await mkdir(directory, { recursive: true });
  return fileURLToPath(new URL(name, directory));
}
