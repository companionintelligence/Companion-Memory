/* eslint-disable @typescript-eslint/no-require-imports */

/**
 * Checks jest.config.mjs's coverage floors against several runs' coverage at once.
 *
 * ci.yml splits the API suite over several jobs. Jest checks `coverageThreshold`
 * at the end of each run, so each job would hold a slice of the tests to a floor
 * set for all of them. The jobs save their coverage instead, and this adds it up
 * and applies the same floors.
 *
 *   node scripts/check-coverage-floor.js <directory> <number of runs>
 *
 * <directory> holds one coverage-final.json per run, at any depth. Fewer files
 * than runs is an error: a missing one would look like lost coverage.
 */

const fs = require('node:fs');
const path = require('node:path');

const { createCoverageMap } = require('istanbul-lib-coverage');

const apiRoot = path.resolve(__dirname, '..');

function coverageFiles(directory) {
  return fs
    .readdirSync(directory, { recursive: true })
    .filter((name) => path.basename(name) === 'coverage-final.json')
    .map((name) => path.join(directory, name))
    .sort();
}

/**
 * Adds the runs up, file by file. A run that never loads a source file still
 * reports it, with every count at zero and a slightly different list of
 * statements. Adding that to a run that did load it would count some statements
 * twice, so it is used only when no run loaded the file, as Jest does.
 */
function mergeCoverage(files) {
  const byFile = new Map();

  for (const file of files) {
    for (const coverage of Object.values(JSON.parse(fs.readFileSync(file, 'utf8')))) {
      byFile.set(coverage.path, [...(byFile.get(coverage.path) ?? []), coverage]);
    }
  }

  const map = createCoverageMap({});

  for (const runs of byFile.values()) {
    const loaded = runs.filter((run) => Object.values(run.s).some((hits) => hits > 0));

    (loaded.length > 0 ? loaded : runs.slice(0, 1)).forEach((run) => map.addFileCoverage(run));
  }

  return map;
}

/** Every floor in `thresholds` that `map` misses, as readable lines. */
function floorProblems(map, thresholds, root = apiRoot) {
  const problems = [];

  for (const [key, floors] of Object.entries(thresholds)) {
    const directory = path.resolve(root, key) + path.sep;
    const files = map.files().filter((file) => file.startsWith(directory));

    if (files.length === 0) {
      problems.push(`${key}: no coverage was collected`);
      continue;
    }

    const summary = createCoverageMap({});

    files.forEach((file) => summary.addFileCoverage(map.fileCoverageFor(file)));

    const totals = summary.getCoverageSummary();

    for (const [metric, floor] of Object.entries(floors)) {
      const { covered, pct, total } = totals[metric];

      if (!(pct >= floor)) {
        problems.push(`${key}: ${metric} ${pct}% is under the floor of ${floor}%`);
      } else {
        console.log(`${key}: ${metric} ${pct}% (${covered}/${total}), floor ${floor}%`);
      }
    }
  }

  return problems;
}

async function main() {
  const [directory, expected] = process.argv.slice(2);

  if (!directory || !Number(expected)) {
    throw new Error('usage: check-coverage-floor.js <directory> <number of runs>');
  }

  const files = coverageFiles(directory);

  if (files.length !== Number(expected)) {
    throw new Error(`expected coverage from ${expected} runs, found ${files.length} in ${directory}`);
  }

  const { default: config } = await import('../jest.config.mjs');
  const problems = floorProblems(mergeCoverage(files), config.coverageThreshold);

  if (problems.length > 0) {
    throw new Error(problems.join('\n'));
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}

module.exports = { floorProblems, mergeCoverage };
