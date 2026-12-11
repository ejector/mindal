import { describe, expect, it } from 'vitest';
import { claudeLineId, claudeResumeLine, isChained, keptLine, programOf } from '../../src/core/restore';

const ID = '0f6b3c2e-1d4a-4b5c-9e8f-7a6b5c4d3e2f';
const OTHER = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('programOf', () => {
  it('is the first word after VAR=value assignments, as its last path part', () => {
    expect(programOf('claude --model opus')).toBe('claude');
    expect(programOf('/opt/homebrew/bin/claude')).toBe('claude');
    expect(programOf('FOO=1 BAR="a b" claude -c')).toBe('claude');
    expect(programOf('"/my dir/claude" x')).toBe('claude');
    expect(programOf('\\claude')).toBe('claude');
    expect(programOf('C:\\Users\\me\\bin\\claude.exe --model opus')).toBe('claude');
    expect(programOf('  cc  ')).toBe('cc');
  });

  it('is null for an empty line, assignments alone or a comment', () => {
    expect(programOf('')).toBeNull();
    expect(programOf('   ')).toBeNull();
    expect(programOf('FOO=1')).toBeNull();
    expect(programOf('# claude')).toBeNull();
  });
});

describe('isChained', () => {
  it('finds unquoted control operators', () => {
    for (const line of ['a && b', 'a || b', 'a; b', 'a | b', 'a & b', 'claude &', 'a|&b', 'a\nb', 'claude "x";']) {
      expect(isChained(line), line).toBe(true);
    }
  });

  it('ignores quoted ones, escaped ones, redirections and comments', () => {
    for (const line of ['claude "a && b"', "claude 'a; b | c'", 'claude a\\;b', 'claude 2>&1', 'claude &> log', 'claude >& log', 'claude # a; b', "claude $'a;b'"]) {
      expect(isChained(line), line).toBe(false);
    }
  });
});

describe('keptLine', () => {
  const commands = ['claude', 'cc', 'htop'];

  it('keeps a listed program line as typed, trimmed', () => {
    expect(keptLine('  claude --model opus "do the task"  ', commands)).toBe('claude --model opus "do the task"');
    expect(keptLine('FOO=1 /usr/local/bin/claude', commands)).toBe('FOO=1 /usr/local/bin/claude');
    expect(keptLine('cc --model opus', commands)).toBe('cc --model opus');
    expect(keptLine('htop -d 5', commands)).toBe('htop -d 5');
  });

  it('drops unlisted programs, empty and chained lines', () => {
    expect(keptLine('vim x', commands)).toBeNull();
    expect(keptLine('', commands)).toBeNull();
    expect(keptLine('cd x && claude', commands)).toBeNull();
    expect(keptLine('claude; ls', commands)).toBeNull();
    expect(keptLine('claude | tee log', commands)).toBeNull();
    expect(keptLine('claude &', commands)).toBeNull();
    expect(keptLine('claude', [])).toBeNull();
  });

  it('drops claude -p/--print anywhere among the options, also in a cluster', () => {
    expect(keptLine('claude -p "hi"', commands)).toBeNull();
    expect(keptLine('claude --model opus --print hi', commands)).toBeNull();
    expect(keptLine('claude -cp', commands)).toBeNull();
    // A prompt that says -p is no option.
    expect(keptLine('claude -- -p', commands)).toBe('claude -- -p');
    expect(keptLine('claude --model -p', commands)).toBe('claude --model -p');
  });

  it('keeps claude attach as typed and drops the other subcommands', () => {
    expect(keptLine('claude attach a1b2c3d4', commands)).toBe('claude attach a1b2c3d4');
    for (const sub of ['agents', 'mcp list', 'doctor', 'update', 'logs x', 'stop x', 'kill x', 'plugin list', 'install']) {
      expect(keptLine(`claude ${sub}`, commands), sub).toBeNull();
    }
    expect(keptLine('claude --model opus mcp', commands)).toBeNull();
    // Quoted, the same word is still the subcommand; a longer prompt is a prompt.
    expect(keptLine("claude 'doctor'", commands)).toBeNull();
    expect(keptLine('claude "doctor, fix this"', commands)).toBe('claude "doctor, fix this"');
    // A value of an option is no subcommand.
    expect(keptLine('claude --model mcp', commands)).toBe('claude --model mcp');
  });
});

describe('claudeLineId', () => {
  it('takes the UUID of --resume, -r and --session-id in every form', () => {
    expect(claudeLineId(`claude --resume ${ID}`)).toBe(ID);
    expect(claudeLineId(`claude --resume=${ID}`)).toBe(ID);
    expect(claudeLineId(`claude -r ${ID}`)).toBe(ID);
    expect(claudeLineId(`claude -r${ID}`)).toBe(ID);
    expect(claudeLineId(`claude --model opus --session-id ${ID} "task"`)).toBe(ID);
    expect(claudeLineId(`claude --session-id=${ID}`)).toBe(ID);
    expect(claudeLineId(`FOO=1 /bin/claude -r "${ID}"`)).toBe(ID);
  });

  it('is null without an id, for a search term, for another program', () => {
    expect(claudeLineId('claude')).toBeNull();
    expect(claudeLineId('claude --resume')).toBeNull();
    expect(claudeLineId('claude -r --model opus')).toBeNull();
    expect(claudeLineId('claude --resume "my session"')).toBeNull();
    expect(claudeLineId('claude -c')).toBeNull();
    expect(claudeLineId(`other --resume ${ID}`)).toBeNull();
    expect(claudeLineId(`claude "--resume ${ID}"`)).toBeNull();
  });

  it('with --fork-session only --session-id names the new conversation', () => {
    expect(claudeLineId(`claude --resume ${ID} --fork-session`)).toBeNull();
    expect(claudeLineId(`claude --resume ${ID} --fork-session --session-id ${OTHER}`)).toBe(OTHER);
  });
});

describe('claudeResumeLine', () => {
  it('drops the prompt and adds --resume <id>, keeping the other words as typed', () => {
    expect(claudeResumeLine('claude --model opus "task"', ID)).toBe(`claude --model opus --resume ${ID}`);
    expect(claudeResumeLine("FOO='a b' /opt/bin/claude --effort high 'fix it' now", ID)).toBe(`FOO='a b' /opt/bin/claude --effort high --resume ${ID}`);
    expect(claudeResumeLine('claude', ID)).toBe(`claude --resume ${ID}`);
    expect(claudeResumeLine('claude --model="opus" -n "My name" task', ID)).toBe(`claude --model="opus" -n "My name" --resume ${ID}`);
  });

  it('keeps option values that look like a prompt and variadic values up to the next option', () => {
    expect(claudeResumeLine('claude --add-dir a b --model opus task', ID)).toBe(`claude --add-dir a b --model opus --resume ${ID}`);
    expect(claudeResumeLine('claude --allowedTools "Bash(git *)" Edit -- "the prompt"', ID)).toBe(`claude --allowedTools "Bash(git *)" Edit --resume ${ID}`);
    expect(claudeResumeLine('claude --debug api task', ID)).toBe(`claude --debug api --resume ${ID}`);
  });

  it('drops -c, --continue, -r/--resume [id], --fork-session and --session-id <id>', () => {
    expect(claudeResumeLine(`claude -c --model opus`, ID)).toBe(`claude --model opus --resume ${ID}`);
    expect(claudeResumeLine(`claude --continue`, ID)).toBe(`claude --resume ${ID}`);
    expect(claudeResumeLine(`claude --resume ${OTHER} --fork-session --model opus`, ID)).toBe(`claude --model opus --resume ${ID}`);
    expect(claudeResumeLine(`claude -r "search term" hi`, ID)).toBe(`claude --resume ${ID}`);
    expect(claudeResumeLine(`claude --resume=${OTHER}`, ID)).toBe(`claude --resume ${ID}`);
    expect(claudeResumeLine(`claude --session-id ${OTHER} --verbose task`, ID)).toBe(`claude --verbose --resume ${ID}`);
    expect(claudeResumeLine(`claude -r --model opus`, ID)).toBe(`claude --model opus --resume ${ID}`);
  });

  it('takes dropped flags out of a short-option cluster', () => {
    expect(claudeResumeLine('claude -cd api', ID)).toBe(`claude -d api --resume ${ID}`);
    expect(claudeResumeLine('claude -cn name', ID)).toBe(`claude -n name --resume ${ID}`);
    // -d takes "r" as its filter: x is the prompt.
    expect(claudeResumeLine('claude -dr x', ID)).toBe(`claude -dr --resume ${ID}`);
    expect(claudeResumeLine(`claude -cr ${OTHER}`, ID)).toBe(`claude --resume ${ID}`);
  });

  it('keeps a claude attach line as it is', () => {
    expect(claudeResumeLine('claude attach a1b2c3d4', ID)).toBe('claude attach a1b2c3d4');
  });
});
