/**
 * `tack echo [--upper] <words...>`: the plugin's command. Tack finds it in
 * package.json (`tack.commands.echo`) and calls run(argv, context) in its own
 * process; argv is everything after `tack echo`, help included.
 */
export function run(argv, context) {
  if (argv.includes("--help") || argv.includes("-h")) {
    context.out("usage: tack echo [--upper] <words...>\n");
    return 0;
  }
  const words = argv.filter((arg) => arg !== "--upper");
  if (words.length === 0) {
    context.err("tack echo: nothing to echo\n");
    return 2;
  }
  const text = words.join(" ");
  context.out(`${argv.includes("--upper") ? text.toUpperCase() : text}\n`);
  return 0;
}
