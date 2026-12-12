// 取得結果を持つ入れ物。watch が読む値（live.tick やパラメータ）が変わったら取り直す。
// イベントが続けて届いたときに何度も取らないよう、2回目以降は少し待ってまとめる
import { errorText } from "./ui.svelte.ts";

export function resource<T>(fetcher: () => Promise<T>, watch: () => unknown = () => 0) {
  const r = $state({ data: undefined as T | undefined, error: "", loading: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let seq = 0;

  const run = async () => {
    const my = ++seq;
    try {
      const d = await fetcher();
      if (my !== seq) return;
      r.data = d;
      r.error = "";
    } catch (e) {
      if (my !== seq) return;
      r.error = errorText(e);
    } finally {
      if (my === seq) r.loading = false;
    }
  };

  $effect(() => {
    watch();
    clearTimeout(timer);
    timer = setTimeout(run, r.data === undefined ? 0 : 200);
    return () => clearTimeout(timer);
  });

  return {
    get data() { return r.data; },
    get error() { return r.error; },
    get loading() { return r.loading; },
    reload: run,
  };
}
