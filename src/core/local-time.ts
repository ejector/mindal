// Local-time formatting shared by the restart separator and the timestamps in file names.

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

export interface LocalTimeParts {
  year: string;
  month: string;
  day: string;
  hours: string;
  minutes: string;
  seconds: string;
}

/** The local date and time of `date`, each part zero-padded to two digits (the year as is). */
export function localTimeParts(date: Date): LocalTimeParts {
  return {
    year: String(date.getFullYear()),
    month: pad(date.getMonth() + 1),
    day: pad(date.getDate()),
    hours: pad(date.getHours()),
    minutes: pad(date.getMinutes()),
    seconds: pad(date.getSeconds()),
  };
}
