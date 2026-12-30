//! What a restored screen gives back, written into a second screen as Mindal's window does.
use mindal_host::screen::Screen;

const COLS: u16 = 40;
const ROWS: u16 = 5;

fn screen(output: &[u8]) -> Screen {
    let mut screen = Screen::new(COLS, ROWS, 1_000).unwrap();
    screen.write(output);
    screen
}

fn restored(from: &Screen) -> Screen {
    screen(&from.restore().unwrap())
}

fn text(screen: &Screen) -> String {
    String::from_utf8(screen.restore().unwrap()).unwrap()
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
    goes_on_after_any_cut("one\r\n\x1b[1m$ vim\x1b[?1049h\x1b[2J\x1b[H\x1b[38;2;10;20;30mжц\x1b]0;title\x07\x1bP$qm\x1b\\\x1b_note\x1b\\\x1b[3;7H語\x1b[0m\x1b[?1049l\r\n\x1b[4mdone");
}
