/**
 * Read a piped stdin to the end, bounded so a runaway producer cannot exhaust
 * memory. A terminal (or closed stream) answers the empty string at once.
 */
export function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => {
      data += chunk;
      if (data.length > 2_000_000) {
        process.stdin.destroy();
        resolve(data);
      }
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}
