// The deterministic echo (#1716): emits a unit and logs, reading the archive
// through the host. Date.now is frozen to the run's start and Math.random is
// seeded from id@version, so two runs of this same artifact emit byte-identical
// output — the spec re-runs it and compares. The random sample in the title is
// the point: identical across runs of one version, different across versions.

const files = host.listFiles();
const first = files.length > 0 ? host.readText(files[0]) : null;

host.log(`files=${files.length}`);
host.log(`first=${first === null ? 'none' : `${first.length}b`}`);
host.log(Date.now() === Date.now() ? 'clock-frozen' : 'clock-drifted');

host.emitUnit({
  externalId: 'echo-1',
  title: `deterministic echo ${Math.random()}`,
  url: 'https://example.test/echo',
  version: 'v1',
});
