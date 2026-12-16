/** Where a command's human lines and its `--json` document go. */
export class Reporter {
  constructor(
    readonly json: boolean,
    private readonly out: NodeJS.WritableStream = process.stdout,
    private readonly err: NodeJS.WritableStream = process.stderr,
  ) {}

  /** A plain line of the human report (suppressed in `--json`, where stdout is the document). */
  line(text = ''): void {
    if (!this.json) this.out.write(`${text}\n`);
  }

  info(text: string): void {
    (this.json ? this.err : this.out).write(`${text}\n`);
  }

  warn(text: string): void {
    this.err.write(`${text}\n`);
  }

  error(text: string): void {
    this.err.write(`${text}\n`);
  }

  /** The machine-readable answer; the only thing on stdout under `--json`. */
  document(value: unknown): void {
    this.out.write(`${JSON.stringify(value, null, 2)}\n`);
  }
}
