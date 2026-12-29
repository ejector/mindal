import { describe, expect, it } from 'vitest';
import { claudeLineId, claudeResumeLine, isChained, isClaudeAttachLine, jobControlLine, keptLine, programOf, resumesCurrentJob, withoutAssignments } from '../../src/core/restore';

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

  it('takes a backslash before a line break as a line continuation, not a new command', () => {
    for (const line of ['claude \\\n--model opus', 'claude \\\r\n--model opus', 'claude "a\\\nb"']) {
      expect(isChained(line), JSON.stringify(line)).toBe(false);
    }
  });
});

describe('jobControlLine', () => {
  it('is foreground for fg and %…, other for bg and jobs, null for anything else', () => {
    for (const line of ['fg', ' fg %1 ', '%', '%1', '%+', '%claude']) expect(jobControlLine(line), line).toBe('foreground');
    for (const line of ['bg', 'bg %2', 'jobs', 'jobs -l']) expect(jobControlLine(line), line).toBe('other');
    for (const line of ['', 'claude', 'fgrep x', 'fg; ls', '%1 &', 'FOO=1 fg', '"fg"x']) expect(jobControlLine(line), line).toBeNull();
  });
});

describe('resumesCurrentJob', () => {
  it('tells the current job from a named one', () => {
    for (const line of ['fg', ' fg ', '%', '%%', '%+', 'fg %', 'fg %%', 'fg %+']) expect(resumesCurrentJob(line), line).toBe(true);
    for (const line of ['fg %1', '%1', '%-', 'fg %-', 'fg 2', '%vim', 'fg %?vi', 'fg %1 %2', '%+ x']) expect(resumesCurrentJob(line), line).toBe(false);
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

  it('drops a claude line with a redirection, quoted ones aside; another program keeps it', () => {
    for (const line of ['claude --debug > log', 'claude 2>&1', 'claude &> log', 'claude >& log', 'claude < prompt.txt', 'claude --model opus >>log', 'claude 2>/dev/null']) {
      expect(keptLine(line, commands), line).toBeNull();
    }
    expect(keptLine('claude "a > b" \\<x', commands)).toBe('claude "a > b" \\<x');
    expect(keptLine('htop > log', commands)).toBe('htop > log');
  });

  it('drops claude --cloud (a cloud session, no local conversation)', () => {
    expect(keptLine('claude --cloud', commands)).toBeNull();
    expect(keptLine('claude --cloud "fix the bug"', commands)).toBeNull();
    expect(keptLine('claude --model opus --cloud=abc', commands)).toBeNull();
    expect(keptLine('claude -- --cloud', commands)).toBe('claude -- --cloud');
  });

  it('drops claude -w/--worktree (Claude runs in a git worktree; resuming there is not documented)', () => {
    expect(keptLine('claude -w', commands)).toBeNull();
    expect(keptLine('claude -w feature "fix it"', commands)).toBeNull();
    expect(keptLine('claude --model opus --worktree=feature', commands)).toBeNull();
    expect(keptLine('claude -cw feature', commands)).toBeNull();
    expect(keptLine('claude -- -w', commands)).toBe('claude -- -w');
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

  it('drops --from-pr [value] and --teleport [session], which pick the conversation too', () => {
    expect(claudeResumeLine('claude --from-pr 42', ID)).toBe(`claude --resume ${ID}`);
    expect(claudeResumeLine('claude --from-pr --model opus', ID)).toBe(`claude --model opus --resume ${ID}`);
    expect(claudeResumeLine('claude --from-pr=https://x/pr/1 --verbose', ID)).toBe(`claude --verbose --resume ${ID}`);
    expect(claudeResumeLine('claude --teleport abc --model opus', ID)).toBe(`claude --model opus --resume ${ID}`);
    expect(claudeResumeLine('claude --teleport', ID)).toBe(`claude --resume ${ID}`);
  });

  it('removes line continuations (a backslash before a line break) outside single quotes', () => {
    expect(claudeResumeLine('claude \\\n--model opus "task"', ID)).toBe(`claude --model opus --resume ${ID}`);
    expect(claudeResumeLine('claude \\\r\n  --model opus \\\n  task', ID)).toBe(`claude --model opus --resume ${ID}`);
    expect(claudeResumeLine('claude --model "op\\\nus" task', ID)).toBe(`claude --model "opus" --resume ${ID}`);
    expect(claudeResumeLine('claude --mo\\\ndel opus task', ID)).toBe(`claude --model opus --resume ${ID}`);
    expect(claudeLineId(`claude \\\n--resume ${ID}`)).toBe(ID);
    // In single quotes a backslash is literal.
    expect(claudeResumeLine("claude --name 'a\\\nb' task", ID)).toBe(`claude --name 'a\\\nb' --resume ${ID}`);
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

describe('isClaudeAttachLine', () => {
  it('tells a claude attach line from other claude lines and other programs', () => {
    expect(isClaudeAttachLine('claude attach a1b2c3d4')).toBe(true);
    expect(isClaudeAttachLine('  FOO=1 /opt/bin/claude --verbose attach a1b2c3d4 ')).toBe(true);
    expect(isClaudeAttachLine('claude --model opus "attach it"')).toBe(false);
    expect(isClaudeAttachLine('claude')).toBe(false);
    expect(isClaudeAttachLine('vim attach')).toBe(false);
  });
});

describe('command substitutions', () => {
  it('are part of the word they are in, nested quotes and groups followed', () => {
    expect(claudeResumeLine('claude --model $(echo opus) "task"', ID)).toBe(`claude --model $(echo opus) --resume ${ID}`);
    expect(claudeResumeLine('claude --model `echo opus` "task"', ID)).toBe(`claude --model \`echo opus\` --resume ${ID}`);
    expect(claudeResumeLine('claude --model "$(cat "my file")" "task"', ID)).toBe(`claude --model "$(cat "my file")" --resume ${ID}`);
    expect(claudeResumeLine('claude --max-turns $(( (1+2) * 3 )) go', ID)).toBe(`claude --max-turns $(( (1+2) * 3 )) --resume ${ID}`);
    expect(claudeResumeLine('claude --model x$(printf ")")y "task"', ID)).toBe(`claude --model x$(printf ")")y --resume ${ID}`);
  });

  it('do not chain or redirect the line with the operators inside them', () => {
    expect(isChained('claude --model $(cat m; echo)')).toBe(false);
    expect(isChained('claude --model `cat m | head -1`')).toBe(false);
    expect(keptLine('claude --model $(cat m 2>/dev/null) go', ['claude'])).toBe('claude --model $(cat m 2>/dev/null) go');
    expect(isChained('claude $(x) ; y')).toBe(true);
  });

  it('keep a POSIX ${…} parameter expansion in one word, nested braces, quotes and groups followed', () => {
    expect(claudeResumeLine('claude --append-system-prompt ${P:-be brief}', ID)).toBe(`claude --append-system-prompt \${P:-be brief} --resume ${ID}`);
    expect(claudeResumeLine('claude --model ${M:-{a b}} "task"', ID)).toBe(`claude --model \${M:-{a b}} --resume ${ID}`);
    expect(claudeResumeLine('claude --model ${M:-"a }"} "task"', ID)).toBe(`claude --model \${M:-"a }"} --resume ${ID}`);
    expect(claudeResumeLine('claude --model ${M:-$(echo "}")} "task"', ID)).toBe(`claude --model \${M:-$(echo "}")} --resume ${ID}`);
    expect(claudeResumeLine('claude --model "${M:-"x y"}" "task"', ID)).toBe(`claude --model "\${M:-"x y"}" --resume ${ID}`);
    for (const line of ['claude --model ${x//a/b}', 'claude --model ${x%;*}', 'claude --model ${x:-a|b}', 'claude --model ${x:-a&b}']) {
      expect(isChained(line), line).toBe(false);
      expect(keptLine(line, ['claude']), line).toBe(line);
    }
    expect(keptLine('claude --model ${x:->a}', ['claude'])).toBe('claude --model ${x:->a}');
    expect(isChained('claude ${x} ; y')).toBe(true);
  });
});

describe('PowerShell lines', () => {
  it('take a backslash as a plain character, also before a closing quote', () => {
    const line = 'claude --model "C:\\models\\" "fix it"';
    expect(keptLine(line, ['claude'], 'pwsh')).toBe(line);
    expect(claudeResumeLine(line, ID, 'pwsh')).toBe(`claude --model "C:\\models\\" --resume ${ID}`);
    expect(claudeResumeLine('claude --add-dir C:\\proj\\ --model opus "fix it"', ID, 'pwsh')).toBe(
      `claude --add-dir C:\\proj\\ --model opus --resume ${ID}`,
    );
    expect(programOf('C:\\tools\\claude.exe --model opus', 'pwsh')).toBe('claude');
  });

  it('escape with a backtick and double a quote inside quotes', () => {
    expect(claudeResumeLine('claude --model "a`"b" "fix `"it`""', ID, 'pwsh')).toBe(`claude --model "a\`"b" --resume ${ID}`);
    expect(claudeResumeLine("claude --model 'it''s' 'fix it'", ID, 'pwsh')).toBe(`claude --model 'it''s' --resume ${ID}`);
    expect(claudeResumeLine('claude --model "say ""hi""" "fix it"', ID, 'pwsh')).toBe(`claude --model "say ""hi""" --resume ${ID}`);
    expect(claudeResumeLine('claude --model opus `\n"fix it"', ID, 'pwsh')).toBe(`claude --model opus --resume ${ID}`);
    expect(claudeLineId(`claude --session-id '${ID}'`, 'pwsh')).toBe(ID);
    expect(isChained('claude "a`";b"', 'pwsh')).toBe(false);
    expect(isChained('claude a`;b', 'pwsh')).toBe(false);
  });

  it('keep subexpressions and groups in one word', () => {
    expect(claudeResumeLine('claude --model $(Get-Model -Name "x y") "fix it"', ID, 'pwsh')).toBe(
      `claude --model $(Get-Model -Name "x y") --resume ${ID}`,
    );
    expect(claudeResumeLine('claude --model (Get-Content m.txt) "fix it"', ID, 'pwsh')).toBe(`claude --model (Get-Content m.txt) --resume ${ID}`);
    expect(claudeResumeLine('claude --add-dir @("a", "b") --model opus go', ID, 'pwsh')).toBe(`claude --add-dir @("a", "b") --model opus --resume ${ID}`);
  });

  it('have no VAR=value prefixes and no job control', () => {
    expect(programOf('FOO=1 claude', 'pwsh')).toBe('FOO=1');
    expect(keptLine('FOO=1 claude', ['claude'], 'pwsh')).toBeNull();
    expect(jobControlLine('%1', 'pwsh')).toBeNull();
    expect(jobControlLine('fg', 'pwsh')).toBeNull();
  });
});

describe('withoutAssignments', () => {
  it('drops the leading VAR=value words of a POSIX line', () => {
    expect(withoutAssignments('  API_KEY=sk-1 FOO="a b" claude --model opus --resume x ')).toBe('claude --model opus --resume x');
    expect(withoutAssignments("claude 'a b'")).toBe("claude 'a b'");
    expect(withoutAssignments('claude attach 3f2a9c')).toBe('claude attach 3f2a9c');
    expect(withoutAssignments('FOO=1')).toBe('FOO=1');
  });

  it('leaves a PowerShell line as it is', () => {
    expect(withoutAssignments('claude --resume x', 'pwsh')).toBe('claude --resume x');
  });
});
