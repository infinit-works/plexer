export function normalizeKey(k) {
    return k.trim().toLowerCase();
}
export class FluentQuery {
    where(q) {
        return this;
    }
    execute() {
        return 1;
    }
}
export function makeQuery() {
    return new FluentQuery();
}
