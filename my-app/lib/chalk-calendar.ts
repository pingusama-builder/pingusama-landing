/** Pure civil-date helpers shared by the public projection and calendar. */
const hk = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Hong_Kong', year: 'numeric', month: 'numeric', day: 'numeric',
});

export function hongKongToday(now = new Date()) {
    const parts = hk.formatToParts(now);
    const part = (name: 'year' | 'month' | 'day') =>
        Number(parts.find(item => item.type === name)!.value);
    return { year: part('year'), month: part('month'), day: part('day') };
}

type CalendarDates = {
    year: number;
    habits: { since: string }[];
    rows: { day: string }[];
};

const yearOf = (day: string) => Number(day.slice(0, 4));

/** Old phones may still label a multi-year snapshot with its original year. */
export function publicYear(data: CalendarDates): number {
    let latest = 0;
    for (const row of data.rows) latest = Math.max(latest, yearOf(row.day));
    for (const habit of data.habits) latest = Math.max(latest, yearOf(habit.since));
    return latest || data.year;
}

/** Index once per response. Rows from other years remain selectable. */
export function indexCalendar<T extends { day: string; habit_slot: number }>(
    data: Omit<CalendarDates, 'rows'> & { rows: T[] },
) {
    const byDay = new Map<string, T[]>();
    const years = new Set<number>([data.year, ...data.habits.map(h => yearOf(h.since))]);
    const daysMarked = new Map<number, number>();
    for (const row of data.rows) {
        const year = yearOf(row.day);
        years.add(year);
        const existing = byDay.get(row.day);
        if (existing) {
            existing.push(row);
            existing.sort((a, b) => a.habit_slot - b.habit_slot);
        } else {
            byDay.set(row.day, [row]);
            daysMarked.set(year, (daysMarked.get(year) ?? 0) + 1);
        }
    }
    return { byDay, years, daysMarked };
}

export function chooseYear(index: ReturnType<typeof indexCalendar>, current: number, selected: number | null) {
    const years = [...new Set([...index.years, current])].sort((a, b) => b - a);
    const year = selected !== null && years.includes(selected) ? selected
        : index.daysMarked.has(current) ? current
        : years.find(y => index.daysMarked.has(y)) ?? Math.max(...index.years);
    return { year, years };
}
