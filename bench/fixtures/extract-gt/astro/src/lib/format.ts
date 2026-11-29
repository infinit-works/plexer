export class TitleFormatter {
    formatTitle(s: string): string { return s.trim(); }
}
export function createFormatter(): TitleFormatter {
    return new TitleFormatter();
}
