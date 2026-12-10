// A cluster stand-in for the load test (scripts/loadtest/cluster.mjs): with AUTOCRAFT_KUBE_FAKE set to its URL, inClusterApi
// returns this client, which sends every call as one JSON POST to `<url>/rpc` ({ method, args }) and gets { ok } or
// { error: { status, message } } back. Exec stdin and output travel base64. Never set it in production.
import type { CapacityApi, ConfigMapApi, EndpointSliceApi, ExecOptions, ExecResult, KubeApi } from "./kube-api.ts";
import { KubeError } from "./kube-api.ts";

type Api = KubeApi & ConfigMapApi & CapacityApi & EndpointSliceApi;

export function fakeKubeApi(url: string): Api {
  const rpc = async (method: string, args: unknown[], timeoutMs = 30_000): Promise<unknown> => {
    let res: Response;
    try {
      res = await fetch(`${url.replace(/\/$/, "")}/rpc`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ method, args }), signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      throw new KubeError(0, `fake cluster unreachable: ${(e as Error).message}`);
    }
    const body = await res.json().catch(() => null) as { ok?: unknown; error?: { status: number; message: string } } | null;
    if (!body) throw new KubeError(res.status || 0, "fake cluster: no answer");
    if (body.error) throw new KubeError(body.error.status, body.error.message);
    return body.ok;
  };
  const stdinOf = async (s: ExecOptions["stdin"]): Promise<string | undefined> => {
    if (s === undefined) return undefined;
    if (Buffer.isBuffer(s)) return s.toString("base64");
    const parts: Buffer[] = [];
    for await (const c of s) parts.push(c);
    return Buffer.concat(parts).toString("base64");
  };
  const call = (method: string) => (...args: unknown[]) => rpc(method, args);
  return {
    listPods: call("listPods") as Api["listPods"],
    createPod: call("createPod") as Api["createPod"],
    deletePod: call("deletePod") as Api["deletePod"],
    podLog: call("podLog") as Api["podLog"],
    listPvcs: call("listPvcs") as Api["listPvcs"],
    createPvc: call("createPvc") as Api["createPvc"],
    deletePvc: call("deletePvc") as Api["deletePvc"],
    getNode: call("getNode") as Api["getNode"],
    canI: call("canI") as Api["canI"],
    getConfigMap: call("getConfigMap") as Api["getConfigMap"],
    createConfigMap: call("createConfigMap") as Api["createConfigMap"],
    patchConfigMap: call("patchConfigMap") as Api["patchConfigMap"],
    listConfigMaps: call("listConfigMaps") as Api["listConfigMaps"],
    getEndpointSlice: call("getEndpointSlice") as Api["getEndpointSlice"],
    patchEndpointSlice: call("patchEndpointSlice") as Api["patchEndpointSlice"],
    listNodes: call("listNodes") as Api["listNodes"],
    listNamespacePods: call("listNamespacePods") as Api["listNamespacePods"],
    getQuota: call("getQuota") as Api["getQuota"],
    resizePodCpu: call("resizePodCpu") as Api["resizePodCpu"],
    async exec(ns: string, pod: string, container: string, argv: string[], opts: ExecOptions): Promise<ExecResult> {
      const r = await rpc("exec", [ns, pod, container, argv, { stdin: await stdinOf(opts.stdin), maxOut: opts.maxOut }], opts.timeoutMs + 10_000) as
        { exitCode: number | null; stdout: string; stderr: string; truncated?: boolean; error?: string; transport?: true };
      const stdout = Buffer.from(r.stdout ?? "", "base64");
      if (opts.onStdout && stdout.length) await opts.onStdout(stdout);
      return {
        exitCode: r.exitCode, stdout: opts.onStdout ? Buffer.alloc(0) : stdout, stderr: Buffer.from(r.stderr ?? "", "base64"), truncated: !!r.truncated,
        ...(r.error !== undefined && { error: r.error }), ...(r.transport && { transport: true as const }),
      };
    },
  };
}
