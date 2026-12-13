// Compare in the fixed-colour frame, allowing commuting consecutive turns on one axis.
async function reconstructionTrace() {
  const { puzzles } = await import('cubing/puzzles');
  const { Alg } = await import('cubing/alg');
  const cube = await puzzles['3x3x3'].kpuzzle();
  const solved = cube.defaultPattern();
  const orders = ['','x','x2',"x'",'z',"z'"].flatMap(x=>['','y','y2',"y'"].map(y=>[x,y].filter(Boolean).join(' ')));
  const solvedCentres = solved.patternData.CENTERS.pieces.join(',');
  const stateKey = (p) => {
    const canonical = orders.map(r=>p.applyAlg(r)).find(q=>q.patternData.CENTERS.pieces.join(',')===solvedCentres);
    if (!canonical) throw Error('Could not normalize cube centers.');
    return JSON.stringify([canonical.patternData.EDGES,canonical.patternData.CORNERS]);
  };
  // Determine the KPuzzle's centre indices from pure rotations rather than assuming its ordering.
  const fixed = ['x','y','z'].map(move=>solved.applyAlg(move).patternData.CENTERS.pieces.flatMap((c,i)=>c===i?[i]:[]));
  const axisOfCentre=new Map(fixed.flatMap((pair,axis)=>pair.map(centre=>[centre,axis])));
  const trace=(scramble,sequence,grouped=true)=>{
    let pattern=solved.applyAlg(scramble), last=stateKey(pattern), pending=last, priorAxis=null;
    const states=[];
    const push=()=>{if(pending!==last){states.push(pending);last=pending;}};
    for(const token of sequence){
      const [move]=new Alg(token).childAlgNodes();
      const family=move?.family;
      if(typeof family!=='string')throw Error('Invalid trace move '+token);
      if(/^[xyz]$/.test(family)){pattern=pattern.applyAlg(token);continue;}
      const face=family.at(0)?.toUpperCase();
      const localAxis=/^[RLM]/.test(face)?0:/^[UDE]/.test(face)?1:/^[FBS]/.test(face)?2:-1;
      if(localAxis===-1)throw Error('Unsupported 3×3 move '+token);
      const axis=axisOfCentre.get(pattern.patternData.CENTERS.pieces[fixed[localAxis][0]]);
      if(priorAxis!==axis)push();
      pattern=pattern.applyAlg(token);
      pending=stateKey(pattern);
      priorAxis=axis;
      if(!grouped)push();
    }
    push();
    return states;
  };
  const terminal=(scramble,sequence)=>stateKey(solved.applyAlg(scramble).applyAlg(sequence.join(' ')));
  return { trace,terminal,solvedState:stateKey(solved) };
}
module.exports = {reconstructionTrace};
