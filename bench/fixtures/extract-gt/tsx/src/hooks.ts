export function withMemo(target: any) { return target; }
export class LabelFormatter {
    formatLabel(raw: string): string {
        return raw.trim();
    }
}
export function createFormatter(): LabelFormatter {
    return new LabelFormatter();
}
