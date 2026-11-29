import { withMemo, createFormatter } from "./hooks";
import { Badge } from "./Badge";
export function renderItem(text: string) {
    return <Badge label={text} />;
}
@withMemo
export class DashboardPanel {
    render(items: string[], unknownFmt: any) {
        // DecoyFormatter.formatLabel("ignored")
        const label = createFormatter().formatLabel("hdr");
        unknownFmt.formatLabel("trap");
        return (
            <section>
                <Badge label={label} />
                {items.map((x) => renderItem(x))}
            </section>
        );
    }
}
