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

/// The processes that end with the program `root`, in the order of the list: the others in its
/// console, and what all these started in a console without a window (`is_hidden`). A process is
/// a child only when it was made after its parent: an older one is a stranger whose own parent had
/// that number before. One whose time is not known is none of them.
pub fn belonging<'a>(root: u32, console: &[u32], list: &'a [Process], mut is_hidden: impl FnMut(u32) -> bool) -> Vec<&'a Process> {
    let mut found: Vec<(u32, u64)> = list
        .iter()
        .filter(|process| process.pid == root || console.contains(&process.pid))
        .filter_map(|process| Some((process.pid, process.created?)))
        .collect();
    let mut next = 0;
    while let Some(&(parent, start)) = found.get(next) {
        next += 1;
        for child in list.iter().filter(|process| process.parent == parent) {
            let Some(created) = child.created.filter(|created| *created > start) else { continue };
            if !found.iter().any(|(pid, _)| *pid == child.pid) && is_hidden(child.pid) {
                found.push((child.pid, created));
            }
        }
    }
    list.iter().filter(|process| process.pid != root && found.iter().any(|(pid, _)| *pid == process.pid)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHELL: u32 = 100;

    /// The PIDs that belong to the shell; every process but those of `shown` is in a hidden console.
    fn found(console: &[u32], list: &[(u32, u32, Option<u64>)], shown: &[u32]) -> Vec<u32> {
        let list: Vec<Process> =
            list.iter().map(|&(pid, parent, created)| Process { pid, parent, name: format!("{pid}.exe"), created }).collect();
        belonging(SHELL, console, &list, |pid| !shown.contains(&pid)).iter().map(|process| process.pid).collect()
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
}
