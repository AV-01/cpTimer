const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const [fixturePath, resultPath, revision, modelsDir] = process.argv.slice(2);
if (!fixturePath || !resultPath || !/^[0-9a-f]{40}$/.test(revision ?? '') || !modelsDir) {
  throw Error('Usage: node scripts/prepare-reconstruction-oracle.cjs FIXTURE.json CLI-RESULT.json CLI-SHA MODEL-DIR');
}
const fixture = JSON.parse(fs.readFileSync(fixturePath));
const result = JSON.parse(fs.readFileSync(resultPath));
const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const clip = path.resolve(path.dirname(fixturePath), fixture.clip);
if (sha256(clip) !== fixture.sha256) throw Error('Fixture video digest mismatch.');
const { scramble, markers, cuberPov, cliOrientation } = fixture;
const input = result.input;
if (result.schemaVersion !== 1 || input?.preset !== 'fast' || input.scramble !== scramble ||
    input.window?.startMs !== markers?.startMs || input.window?.stopMs !== markers?.stopMs ||
    !cliOrientation?.top || !cliOrientation?.front ||
    cliOrientation.top !== input.orientation?.top || cliOrientation.front !== input.orientation?.front ||
    typeof result.solved !== 'boolean' || !Array.isArray(result.moves) ||
    result.moves.some(m => typeof m.move !== 'string')) {
  throw Error('CLI result is not a Fast run with the fixture scramble, solve window and orientation.');
}
const modelHashes = ['cube-bbox-640.onnx', 'cube-pose-256.onnx'].map(name=>sha256(path.join(modelsDir,name)));
console.log(JSON.stringify({sha256:fixture.sha256,scramble,markers,cuberPov,revision,preset:'fast',
  modelHashes,solved:result.solved,moves:result.moves.map(m=>m.move)},null,2));
