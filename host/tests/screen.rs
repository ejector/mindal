//! What a restored screen gives back, written into a second screen as Mindal's window does.
use mindal_host::osc::Osc;
use mindal_host::parser::{MAX_SEQUENCE, MAX_STRING};
use mindal_host::screen::{Event, Screen};
use mindal_host::window::InputModes;

const COLS: u16 = 40;
const ROWS: u16 = 5;

fn screen(output: &[u8]) -> Screen {
    let mut screen = Screen::new(COLS, ROWS, 1_000).unwrap();
    screen.write(output);
    screen
}

fn restored(from: &Screen) -> Screen {
    screen(&from.window().unwrap())
}

fn text(screen: &Screen) -> String {
    String::from_utf8(screen.window().unwrap()).unwrap()
}

fn numbered(lines: std::ops::Range<usize>) -> String {
    lines.map(|n| format!("line {n}.\r\n")).collect()
}

#[test]
fn history_comes_back_whole_and_in_order() {
    let original = screen(format!("{}\x1b[1;31mred", numbered(0..500)).as_bytes());
    let copy = restored(&original);
    assert_eq!(text(&copy), text(&original));

    let text = text(&copy);
    let places: Vec<_> = (0..500).map(|n| text.find(&format!("line {n}.")).unwrap_or_else(|| panic!("line {n} is gone"))).collect();
    assert!(places.is_sorted());
}

#[test]
fn history_over_the_limit_keeps_at_least_the_limit() {
    const LIMIT: usize = 10_000;
    const WRITTEN: usize = 13_000;
    let mut screen = Screen::new(COLS, ROWS, LIMIT).unwrap();
    screen.write(numbered(0..WRITTEN).as_bytes());

    let kept: Vec<usize> = text(&screen).split("line ").skip(1).map(|rest| rest.split('.').next().unwrap().parse().unwrap()).collect();
    assert!((LIMIT..LIMIT + 2_000).contains(&kept.len()), "{} lines are kept", kept.len());
    assert!(kept.iter().copied().eq(WRITTEN - kept.len()..WRITTEN), "the kept lines are not the last ones in order");
}

#[test]
fn normal_screen_is_kept_under_the_alternate_one() {
    let mut original = screen(format!("{}$ vim", numbered(0..20)).as_bytes());
    let before = text(&original);
    original.write(b"\x1b[?1049h\x1b[2J\x1b[Hedited file");
    let mut copy = restored(&original);
    assert_eq!(text(&copy), text(&original));
    assert!(text(&copy).contains("edited file"));

    // The program leaves the alternate screen: what was there before it is back in both.
    for screen in [&mut original, &mut copy] {
        screen.write(b"\x1b[?1049l");
        assert_eq!(text(screen), before);
    }
}

/// Cuts the output after every byte, restores the screen there and writes the rest.
fn goes_on_after_any_cut(output: &str) {
    let output = output.as_bytes();
    let whole = text(&screen(output));
    for cut in 0..=output.len() {
        let mut copy = restored(&screen(&output[..cut]));
        copy.write(&output[cut..]);
        assert_eq!(text(&copy), whole, "cut after byte {cut}");
    }
}

#[test]
fn output_goes_on_after_a_cut_at_any_byte() {
    goes_on_after_any_cut("a\x1b[38;2;10;20;30mb\x1b]0;title\x07\x1b[4mжц\x1b[0m\x1b[3;7H語\x1b[?2004hend");
}

#[test]
fn output_with_the_alternate_screen_goes_on_after_a_cut_at_any_byte() {
    goes_on_after_any_cut("one\r\n\x1b[1m$ vim\x1b[?1049h\x1b[2J\x1b[H\x1b[38;2;10;20;30mжц\x1b]0;title\x07\x1bP1$qж\x1b\\\x1b_note\x1b\\\x1b[3;7H語\x1b[0m\x1b[?1049l\r\n\x1b[4mdone");
}

/// The replies to `output`, one after the other.
fn replies(screen: &mut Screen, output: &str) -> String {
    let events = screen.write(output.as_bytes()).into_iter();
    events.filter_map(|(_, event)| if let Event::Reply(reply) = event { Some(reply) } else { None }).collect()
}

fn osc(ident: u32, data: &str) -> Osc {
    Osc { ident, data: data.into() }
}

#[test]
fn an_emoji_of_several_characters_takes_two_cells() {
    // Also after a program turned the mode off that libghostty-vt has for this, or reset it.
    for before in ["", "\x1b[?2027l", "\x1b[?2027l\x1bc", "\x1b[?2027h\x1b[!p", "\x1b[?1049h"] {
        let mut screen = screen(before.as_bytes());
        for emoji in ["🇷🇺", "1️⃣", "👨‍👩‍👧", "👍🏽", "❤️", "😀"] {
            assert_eq!(replies(&mut screen, &format!("\r{emoji}\x1b[6n")), "\x1b[1;3R", "{emoji} after {before:?}");
            assert!(screen.text(None).unwrap().contains(emoji), "{emoji} after {before:?}");
        }
    }
}

#[test]
fn the_text_has_whole_lines_without_the_empty_end() {
    let long = "word ".repeat(20);
    let mut screen = screen(format!("one  \r\n\r\n{long}\r\n\x1b[31mtwo\x1b[0m \u{a0}\r\n\r\n\r\n").as_bytes());
    assert_eq!(screen.text(None).unwrap(), format!("one\n\n{}\ntwo", long.trim_end()));
    assert_eq!(screen.text(Some(2)).unwrap(), format!("{}\ntwo", long.trim_end()));
    assert_eq!(screen.text(Some(0)).unwrap(), "");
    screen.write(b"\x1b[?1049h\x1b[Hin vim");
    assert_eq!(screen.text(None).unwrap(), "in vim");
}

#[test]
fn the_history_is_the_normal_screen_without_modes() {
    let mut screen = screen(b"one\r\n\x1b[1mtwo\x1b[0m\x1b[?2004h\x1b[?1h\x1b[?25l\x1b]11;#123456\x07");
    let history = screen.history().unwrap();
    assert_eq!(String::from_utf8(history.clone()).unwrap().replace("\x1b[0m", ""), "one\r\n\x1b[1mtwo");
    screen.write(b"\x1b[?1049h\x1b[Hin vim");
    assert_eq!(screen.history().unwrap(), history);
}

#[test]
fn the_window_gets_the_colours_that_the_program_set() {
    let original = screen(b"\x1b]11;#102030\x07\x1b]4;1;#405060\x07");
    let mut copy = restored(&original);
    let asked = replies(&mut copy, "\x1b]11;?\x07\x1b]4;1;?\x07");
    assert_eq!(asked, "\x1b]11;rgb:1010/2020/3030\x1b\\\x1b]4;1;rgb:4040/5050/6060\x1b\\");
}

#[test]
fn the_input_modes_are_reported_when_they_change() {
    let output = b"\x1b[?2004h\x1b[?2004h.\x1b[?1h\x1bc";
    let modes = |bracketed_paste, application_cursor| Event::InputModes(InputModes { bracketed_paste, application_cursor });
    assert_eq!(screen(b"").write(output), [(8, modes(true, false)), (22, modes(true, true)), (24, modes(false, false))]);
}

#[test]
fn reported_osc_are_found_in_any_pieces() {
    for end in ["\x07", "\x1b\\", "\u{9c}"] {
        let output = ["\x1b]0;жц; title", "text\x1b]7;file://host/a%20b", "\x1b]133;A", "$ \x1b]133;B", "\x1b]633;E;ls \\x3b;nonce", "\x1b]133;C", "\x1b]2;", "\x1b]52;c;x"]
            .map(|sequence| format!("{sequence}{end}"));
        let expected = [
            osc(0, "жц; title"),
            osc(7, "file://host/a%20b"),
            osc(133, "A"),
            osc(133, "B"),
            osc(633, "E;ls \\x3b;nonce"),
            osc(133, "C"),
            osc(2, ""),
        ];
        // The place of each is the end of its sequence; `ESC \` ends one with its first byte.
        let sizes = output.iter().scan(0, |sum, sequence| {
            *sum += sequence.len();
            Some(*sum - usize::from(end == "\x1b\\"))
        });
        let expected: Vec<_> = sizes.zip(expected.map(Event::Osc)).collect();
        let output = output.concat();
        assert_eq!(screen(b"").write(output.as_bytes()), expected);

        for size in [1, 2, 3, 7] {
            let mut screen = screen(b"");
            let mut found = Vec::new();
            for (i, part) in output.as_bytes().chunks(size).enumerate() {
                found.extend(screen.write(part).into_iter().map(|(at, event)| (i * size + at, event)));
            }
            assert_eq!(found, expected, "in pieces of {size}");
        }
    }
}

#[test]
fn a_cancelled_or_too_long_osc_is_ignored() {
    let long = "x".repeat(MAX_STRING);
    let mut screen = screen(format!("\x1b]0;a\x18\x1b]0;b\x1a\x1b]0;c\u{9b}m\x1b]0;d\u{90}\x1b\\\x1b]0;{long}\x07").as_bytes());
    assert_eq!(screen.facts().title, None);
    assert_eq!(screen.text(None).unwrap(), "");
    // It is still ignored when the screen is given back in the middle of it.
    screen.write(format!("\x1b]0;{long}").as_bytes());
    let given = screen.window().unwrap();
    assert!(given.len() < 1_000);
    let mut copy = restored(&screen);
    copy.write(b"rest\x07text");
    assert_eq!((copy.text(None).unwrap().as_str(), &copy.facts().title), ("text", &None));
}

#[test]
fn a_sequence_without_end_does_not_fill_the_memory() {
    for (start, part, end) in [("\x1b[", "1;", "m"), ("\x1b", "(", "0"), ("\x1bP", "1;", "q\x1b\\")] {
        let mut screen = screen(b"a");
        screen.write(start.as_bytes());
        screen.write(part.repeat(1 << 20).as_bytes());
        let given = screen.window().unwrap();
        assert!(given.len() < 2 * MAX_SEQUENCE, "{} bytes for {start:?}", given.len());
        for mut screen in [restored(&screen), screen] {
            screen.write(format!("{part}{end}bqx").as_bytes());
            assert_eq!(screen.text(None).unwrap(), "abqx", "after {start:?}");
            assert!(!text(&screen).contains("\x1b[1m"), "{start:?} is ignored");
        }
    }
}

#[test]
fn a_resize_in_the_middle_of_a_character_or_a_sequence_keeps_it() {
    let output = "ab\x1b[1mжц\x1b[0m語😀end".as_bytes();
    let mut whole = screen(output);
    whole.resize(30, 4).unwrap();
    for cut in 0..=output.len() {
        let mut screen = screen(&output[..cut]);
        screen.resize(30, 4).unwrap();
        screen.write(&output[cut..]);
        assert_eq!(text(&screen), text(&whole), "cut after byte {cut}");
    }
}

#[test]
fn a_size_of_nothing_is_refused_and_changes_nothing() {
    let mut screen = screen(b"\x1b[2;4r\x1b[?6hone\r\ntwo");
    let before = text(&screen);
    for (cols, rows) in [(COLS, 0), (0, ROWS)] {
        assert!(screen.resize(cols, rows).is_err());
        assert_eq!(text(&screen), before);
        assert_eq!(replies(&mut screen, "\x1bP$qr\x1b\\"), "\x1bP1$r2;4r\x1b\\");
    }
}

#[test]
fn facts_are_the_last_ones_and_the_marks_since_the_prompt() {
    let mut screen = screen(b"\x1b]0;one\x07\x1b]2;two\x07\x1b]7;file:///a\x07\x1b]7;file:///b\x07");
    assert_eq!((&screen.facts().title, &screen.facts().folder), (&Some(osc(2, "two")), &Some(osc(7, "file:///b"))));

    screen.write(b"\x1b]133;A\x07\x1b]133;B\x07\x1b]633;E;false;n\x07\x1b]133;C\x07\x1b]133;D;1;n\x07\x1b]133;A\x07");
    assert_eq!(screen.facts().marks, [osc(133, "D;1;n"), osc(133, "A")]);
    screen.write(b"\x1b]133;B\x07\x1b]633;E;top;n\x07\x1b]133;C\x07");
    let running = [osc(133, "D;1;n"), osc(133, "A"), osc(133, "B"), osc(633, "E;top;n"), osc(133, "C")];
    assert_eq!(screen.facts().marks, running);
    // A reset of the screen changes nothing about the shell.
    screen.write(b"\x1bc");
    assert_eq!(screen.facts().marks, running);

    // The shell's end of a line stays behind a second prompt and the marks of another integration.
    screen.write(b"\x1b]133;D;0;n\x07\x1b]133;A\x07\x1b]133;D;0\x07\x1b]133;A\x07\x1b]133;B\x07\x1b]133;A\x07");
    assert_eq!(screen.facts().marks, [osc(133, "D;0;n"), osc(133, "D;0"), osc(133, "A")]);

    // A program that prints marks without end does not fill the memory.
    screen.write("\x1b]133;C\x07".repeat(10_000).as_bytes());
    assert!(screen.facts().marks.len() <= 64);
    screen.write(format!("\x1b]633;E;{}\x07", "x".repeat(MAX_STRING - 10)).repeat(5).as_bytes());
    assert!(screen.facts().marks.iter().map(|mark| mark.data.len()).sum::<usize>() <= MAX_STRING);
}

#[test]
fn an_emoji_that_loses_its_second_column_stays_in_the_first() {
    let shown = |output: &str| screen(output.as_bytes()).text(None).unwrap();
    // What vim writes: it takes these emoji for one column.
    for (emoji, narrow) in [("⚠️", "⚠"), ("❤️", "❤"), ("1️⃣", "1⃣")] {
        assert_eq!(shown(&format!("- {emoji}\x1b[1;4H: note")), format!("- {narrow}: note"));
        assert_eq!(shown(&format!("- {emoji} note\x1b[1;4H\x1b[K")), format!("- {narrow}"));
    }
    // These are wide by themselves, and after steps back it is the emoji that is written over.
    assert_eq!(shown("- 😀\x1b[1;4H: note"), "-  : note");
    assert_eq!(shown("- ⚠️\u{8}: note"), "-  : note");
}

#[test]
fn an_emoji_stays_when_the_output_is_cut_at_any_byte() {
    let output = "\x1b[1;31m⚠️\x1b[0m\x1b[1;2H語\x1b[2;1H❤️\x1b[2;2H😀x\x1b[3;1H⚠️\x1b[3;2H\u{301}y";
    goes_on_after_any_cut(output);
    let whole = text(&screen(output.as_bytes()));
    for cut in 0..=output.len() {
        let mut screen = screen(&output.as_bytes()[..cut]);
        screen.write(b"");
        screen.write(&output.as_bytes()[cut..]);
        assert_eq!(text(&screen), whole, "cut after byte {cut}");
    }
}

#[test]
fn the_text_has_no_gap_before_a_wide_character_that_wrapped() {
    let lines = ["✅", "❤️", "🇺🇦", "👩🏽‍💻", "語"].map(|wide| format!("{}{wide}yz", "x".repeat(usize::from(COLS) - 1)));
    assert_eq!(screen(lines.join("\r\n").as_bytes()).text(None).unwrap(), lines.join("\n"));
}

#[test]
fn cells_put_before_a_wide_character_that_wrapped_stay_in_its_row() {
    let mut original = Screen::new(6, ROWS, 100).unwrap();
    original.write("👩x1️⃣⌚\u{8}\u{8}\x1b[@ष".as_bytes());
    let mut copy = Screen::new(6, ROWS, 100).unwrap();
    copy.write(&original.window().unwrap());
    assert_eq!(copy.text(None).unwrap(), "👩x1️⃣\nष⌚");
    assert_eq!(replies(&mut copy, "\x1b[6n"), replies(&mut original, "\x1b[6n"));
}

#[test]
fn a_wide_character_made_narrow_after_it_wrapped_wraps_again() {
    let mut original = Screen::new(6, ROWS, 100).unwrap();
    original.write(".....⌚\u{fe0e}|".as_bytes());
    let mut copy = Screen::new(6, ROWS, 100).unwrap();
    copy.write(&original.window().unwrap());
    // One line still: a wider terminal shows it in one row.
    for screen in [&mut original, &mut copy] {
        screen.resize(20, ROWS).unwrap();
    }
    assert_eq!(copy.text(None).unwrap(), original.text(None).unwrap());
    assert_eq!(replies(&mut copy, "\x1b[6n"), replies(&mut original, "\x1b[6n"));
}
