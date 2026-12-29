/**
 * Add ClashKing's still picture for every level of the non-defense Home Village buildings to an art package.
 * Defenses, traps and walls already have exact art in the package. Reads a finished package and writes a new
 * one outside the repository, so no picture is stored in it. Run it after stills.py.
 *
 *   node ops/weights/local-assets/building-icons.mjs --package <release-directory> --out <new-external-release-directory>
 */
import { createHash } from 'node:crypto';
import { access, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile, chmod, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { activeBuildArtCatalog } from '../active-build-art.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SOURCE = 'https://assets.clashk.ing';
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const slug = (name) => name.toLowerCase().replace(/\./g, '').replace(/ /g, '_');

export async function addBuildingIcons({ packageDirectory, outputDirectory, fetcher = globalThis.fetch }) {
  const target = path.resolve(outputDirectory);
  const relative = path.relative(projectRoot, target);
  if (!relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) throw new Error('output must be outside the public repository tree');
  if (await access(target).then(() => true, () => false)) throw new Error('output already exists; choose a fresh directory');

  const download = async (file) => {
    const response = await fetcher(new URL(file, `${SOURCE}/`).href);
    if (!response.ok) throw new Error(`${file} answered ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  };
  const published = Object.values(JSON.parse(await download('manifest.json')).assets).flat().filter((asset) => !asset.animated);
  const wanted = [], withoutPicture = [];
  for (const { id, name, category } of activeBuildArtCatalog) {
    if (category !== 'building') continue;
    const folder = `buildings/home-village/${slug(name)}/level_`;
    const levels = published.flatMap((asset) => {
      const level = asset.path.startsWith(folder) ? /^([1-9]\d*)\.webp$/.exec(asset.path.slice(folder.length))?.[1] : null;
      return level ? [{ id, level: Number(level), file: asset.path, sha: asset.sha }] : [];
    });
    if (levels.length) wanted.push(...levels); else withoutPicture.push(name);
  }
  wanted.sort((a, b) => a.id - b.id || a.level - b.level);

  await mkdir(path.dirname(target), { recursive: true });
  const stage = await mkdtemp(path.join(path.dirname(target), '.weight-icons-'));
  try {
    const assets = path.join(stage, 'assets', 'weight-lab');
    await cp(path.join(packageDirectory, 'assets', 'weight-lab'), assets, { recursive: true });
    const manifest = JSON.parse(await readFile(path.join(assets, 'manifest.json'), 'utf8'));
    if (manifest.schema !== 'weight-lab-public-assets/v1') throw new Error('unsupported public asset package schema');
    manifest.buildings = [];
    // A few at a time: the list is a few hundred small files.
    for (let start = 0; start < wanted.length; start += 8) {
      manifest.buildings.push(...await Promise.all(wanted.slice(start, start + 8).map(async ({ id, level, file, sha }) => {
        const bytes = await download(file);
        const hash = digest(bytes);
        if (hash !== sha) throw new Error(`${file} does not match its published hash`);
        await writeFile(path.join(assets, `${hash}.webp`), bytes);
        return { id, level, still: { url: `/assets/weight-lab/${hash}.webp`, mediaType: 'image/webp', sha256: hash, bytes: bytes.length, animated: false } };
      })));
    }
    await writeFile(path.join(assets, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    const sums = await Promise.all((await readdir(assets)).sort()
      .map(async (name) => `${digest(await readFile(path.join(assets, name)))}  assets/weight-lab/${name}`));
    await writeFile(path.join(stage, 'SHA256SUMS'), `${sums.join('\n')}\n`);
    await chmod(stage, 0o755);
    await rename(stage, target);
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
  return { icons: wanted.length, withoutPicture };
}

async function main(argv) {
  const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const packageDirectory = option('--package'), outputDirectory = option('--out');
  if (!packageDirectory || !outputDirectory) throw new Error('usage: node building-icons.mjs --package <release-directory> --out <new-external-release-directory>');
  process.stdout.write(`${JSON.stringify(await addBuildingIcons({ packageDirectory, outputDirectory }))}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
