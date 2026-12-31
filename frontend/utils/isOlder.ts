/** True when app version `a` is older than `b`, compared number by number ("1.0.9" < "1.0.10"). */
export function isOlder(a: string, b: string): boolean {
    const [x, y] = [a, b].map((v) => v.split('.').map(Number));
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
        const diff = (x[i] ?? 0) - (y[i] ?? 0);
        if (diff) return diff < 0; // NaN from a non-version is falsy: nobody is blocked
    }
    return false;
}
