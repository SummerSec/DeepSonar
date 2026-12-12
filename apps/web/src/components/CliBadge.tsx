import { Asterisk, BracketsCurly, CodeSimple, Function, TerminalWindow, Waves } from "@phosphor-icons/react";
import { CLI_LABEL } from "../provider-account-helpers";

const icons = {
  "claude-code": Asterisk,
  pi: Function,
  dsh: Waves,
  codex: BracketsCurly,
  "open-code": CodeSimple,
} as const;

export function CliIcon({ cli }: { cli: string }) {
  const Icon = Object.hasOwn(icons, cli) ? icons[cli as keyof typeof icons] : TerminalWindow;
  return <Icon size={17} weight="bold" aria-hidden="true" />;
}

export const cliLabel = (cli: string) => Object.hasOwn(CLI_LABEL, cli) ? CLI_LABEL[cli] : cli;

export function CliBadge({ cli }: { cli: string | null | undefined }) {
  if (!cli || cli === "—") return <span className="theme-muted">—</span>;
  return <span className="cli-badge" title={cliLabel(cli)}><CliIcon cli={cli} />{cliLabel(cli)}</span>;
}
