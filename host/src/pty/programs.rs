//! Which processes of Windows belong to a session's program. The system keeps the number of a
//! process' parent after that has ended, and gives numbers out again, so a number alone never says
//! that a process is a session's.

/// A process as the system's list shows it.
pub struct Process {
    pub pid: u32,
    /// The number of the process that started it; another process may have it by now.
    pub parent: u32,
    pub name: String,
    /// When it was made; none when that cannot be read.
    pub created: Option<u64>,
}

/// Where a process runs.
#[derive(Clone, Copy, PartialEq)]
pub enum Place {
    /// In a console without a window: a job of PowerShell.
    Hidden,
    /// In a console with a window, or in none: it goes on by itself.
    Apart,
    /// It was made just now and is in no console yet: nobody can tell.
    Starting,
}

/// Which processes are in the console that a process made at the time `server` serves. `noted`: those for
/// which the system has noted its number, with the times at which they were made. That number stays when a
/// console is closed, so an older one may have it from an earlier console, whose server had the same
/// number. Such a process counts only when the console itself lists it (`attached`): it may have come
/// from another one. The console is asked only for these. One made in the same moment is as good as older.
pub fn in_console(server: u64, noted: &[(u32, u64)], attached: impl FnOnce() -> Vec<u32>) -> Vec<u32> {
    let (since, before): (Vec<_>, Vec<_>) = noted.iter().partition(|(_, created)| *created > server);
    let listed = if before.is_empty() { Vec::new() } else { attached() };
    let came = before.into_iter().filter(|(pid, _)| listed.contains(pid));
    since.into_iter().chain(came).map(|(pid, _)| pid).collect()
}

/// The processes that end with the program `root`, in the order of the list: the others in its
/// console, and what all these started in a console without a window (`place`). A process is
/// a child only when it was made after its parent: an older one is a stranger whose own parent had
/// that number before. One whose time is not known is none of them. `earlier`: processes that were
/// found before and may have ended since, with their times; the caller holds them open, so that
/// their numbers are still theirs. The second value: a child of these is still starting.
pub fn belonging<'a>(
    root: u32,
    console: &[u32],
    earlier: &[(u32, u64)],
    list: &'a [Process],
    mut place: impl FnMut(&Process) -> Place,
) -> (Vec<&'a Process>, bool) {
    let mut found = earlier.to_vec();
    for process in list.iter().filter(|process| process.pid == root || console.contains(&process.pid)) {
        found.extend(process.created.map(|created| (process.pid, created)).filter(|one| !earlier.contains(one)));
    }
    let (mut next, mut is_starting) = (0, false);
    while let Some(&(parent, start)) = found.get(next) {
        next += 1;
        for child in list.iter().filter(|process| process.parent == parent) {
            let Some(created) = child.created.filter(|created| *created > start) else { continue };
            if found.contains(&(child.pid, created)) {
                continue;
            }
            match place(child) {
                Place::Hidden => found.push((child.pid, created)),
                Place::Starting => is_starting = true,
                Place::Apart => {}
            }
        }
    }
    let is_found = |process: &&Process| process.pid != root && process.created.is_some_and(|created| found.contains(&(process.pid, created)));
    (list.iter().filter(is_found).collect(), is_starting)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHELL: u32 = 100;

    fn table(list: &[(u32, u32, Option<u64>)]) -> Vec<Process> {
        list.iter().map(|&(pid, parent, created)| Process { pid, parent, name: format!("{pid}.exe"), created }).collect()
    }

    fn pids((found, is_starting): (Vec<&Process>, bool)) -> (Vec<u32>, bool) {
        (found.iter().map(|process| process.pid).collect(), is_starting)
    }

    /// The PIDs that belong to the shell; every process but those of `shown` is in a hidden console.
    fn found(console: &[u32], list: &[(u32, u32, Option<u64>)], shown: &[u32]) -> Vec<u32> {
        let place = |process: &Process| if shown.contains(&process.pid) { Place::Apart } else { Place::Hidden };
        pids(belonging(SHELL, console, &[], &table(list), place)).0
    }

    #[test]
    fn a_process_older_than_the_server_of_a_console_is_in_it_only_when_the_console_lists_it() {
        let noted = [(101, 60), (102, 40), (103, 50), (104, 51), (105, 10)];
        // 102 outlived an earlier console, whose server had the same number; 105 came into this one later.
        assert_eq!(in_console(50, &noted, || vec![101, 105, 106]), [101, 104, 105]);
        // After the close nobody lists anything: who was found before is held by the host.
        assert_eq!(in_console(50, &noted, Vec::new), [101, 104]);
        assert_eq!(in_console(50, &[], || panic!("nobody has to be asked for")), [0; 0]);
        assert_eq!(in_console(50, &[(101, 60)], || panic!("nobody has to be asked for")), [101]);
    }

    #[test]
    fn what_is_in_the_console_belongs_to_a_program_and_what_it_started_in_a_hidden_one() {
        let list = [
            // A job of a job comes before its parent in the list.
            (90, 104, Some(40)),
            (SHELL, 1, Some(10)),
            // In the console, whoever started it.
            (101, SHELL, Some(20)),
            (102, 7, Some(5)),
            // In a hidden console of its own, also below what is in the console; with a window.
            (103, SHELL, Some(20)),
            (104, 101, Some(30)),
            (105, SHELL, Some(20)),
            (106, 105, Some(30)),
            // Somebody else's.
            (107, 1, Some(20)),
        ];
        assert_eq!(found(&[SHELL, 101, 102], &list, &[105]), [90, 101, 102, 103, 104]);
    }

    #[test]
    fn a_process_older_than_its_parent_is_a_stranger_with_all_that_it_started() {
        // Its own parent had the number of the shell, or of a program in the console, or of a job.
        let list = [
            (SHELL, 1, Some(100)),
            (101, SHELL, Some(110)),
            (102, SHELL, Some(120)),
            (201, SHELL, Some(50)),
            (202, 201, Some(130)),
            (203, 101, Some(109)),
            (204, 102, Some(119)),
            // Made in the same moment: nobody can tell.
            (205, SHELL, Some(100)),
        ];
        assert_eq!(found(&[SHELL, 101], &list, &[]), [101, 102]);
    }

    #[test]
    fn a_process_whose_time_cannot_be_read_is_left_out_with_all_that_it_started() {
        let list = [(SHELL, 1, Some(10)), (101, SHELL, None), (102, SHELL, None), (103, 101, Some(20)), (104, 102, Some(20))];
        assert_eq!(found(&[SHELL, 101], &list, &[]), [0; 0]);
        // Without that of the shell nothing is known to be its child; its console is its own.
        let list = [(SHELL, 1, None), (101, SHELL, Some(20)), (102, SHELL, Some(20)), (103, 101, Some(30))];
        assert_eq!(found(&[SHELL, 101], &list, &[]), [101, 103]);
    }

    #[test]
    fn processes_that_name_each_other_as_parents_are_taken_once() {
        let list = [(SHELL, 101, Some(10)), (101, SHELL, Some(20)), (102, 102, Some(20))];
        assert_eq!(found(&[SHELL], &list, &[]), [101]);
    }

    #[test]
    fn what_a_program_started_before_it_ended_still_belongs_to_the_session() {
        // The shell and a program of it (101) have ended; that one's number is still its own.
        let list = [(102, 101, Some(30)), (103, 102, Some(40)), (104, 101, Some(15)), (105, 7, Some(30))];
        let hidden = |_: &Process| Place::Hidden;
        assert_eq!(pids(belonging(SHELL, &[], &[(SHELL, 10), (101, 20)], &table(&list), hidden)).0, [102, 103]);
        // Nobody knows what a number was that is not held.
        assert_eq!(pids(belonging(SHELL, &[], &[(SHELL, 10)], &table(&list), hidden)).0, [0; 0]);
        // One that is still there is listed once.
        let list = [(SHELL, 1, Some(10)), (101, SHELL, Some(20))];
        assert_eq!(pids(belonging(SHELL, &[101], &[(SHELL, 10), (101, 20)], &table(&list), hidden)).0, [101]);
    }

    #[test]
    fn a_child_that_is_in_no_console_yet_is_told_apart() {
        let list = [(SHELL, 1, Some(10)), (101, SHELL, Some(20)), (102, 101, Some(30)), (103, 7, Some(30))];
        let place = |starting: u32| move |process: &Process| if process.pid == starting { Place::Starting } else { Place::Apart };
        assert_eq!(pids(belonging(SHELL, &[SHELL, 101], &[], &table(&list), place(102))), (vec![101], true));
        // Somebody else's.
        assert_eq!(pids(belonging(SHELL, &[SHELL, 101], &[], &table(&list), place(103))), (vec![101], false));
    }
}
