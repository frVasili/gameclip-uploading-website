// Where a new job goes: preparing (seconds) before converting previews (minutes), then everyone's first job before anyone's second.
export function place(queue, running, job) {
  const turn = (j, before) => before.filter((x) => x.owner === j.owner).length, rank = (j, before) => [j.kind === 'preview' ? 1 : 0, turn(j, before)];
  const now = running ? [running] : [], [kind, mine] = rank(job, [...now, ...queue]);
  const at = queue.findIndex((j, i) => { const [k, t] = rank(j, [...now, ...queue.slice(0, i)]); return k > kind || (k === kind && t > mine); });
  queue.splice(at < 0 ? queue.length : at, 0, job);
}
