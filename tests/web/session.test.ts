import { afterEach, describe, expect, it, vi } from "vitest";
import { api, openEventSource } from "../../web/src/api";
import { authenticationRequired, factoryFetch, signIn, subscribeToSession } from "../../web/src/session";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("browser session", () => {
  it("prompts once for concurrent challenges, then sends credentials to API and event streams only", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    const listener = vi.fn();
    const unsubscribe = subscribeToSession(listener);
    await Promise.allSettled([api.products(), api.providers()]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(authenticationRequired()).toBe(true);
    await expect(signIn("invalid")).rejects.toThrow("rejected");
    expect(authenticationRequired()).toBe(true);

    fetchMock.mockResolvedValueOnce(Response.json({ products: [] }));
    await signIn("sample");
    expect(authenticationRequired()).toBe(false);
    await expect(factoryFetch("https://example.org/elsewhere", {})).rejects.toThrow("API path");
    fetchMock.mockResolvedValueOnce(Response.json({ products: [] }));
    await api.products();
    fetchMock.mockResolvedValueOnce(new Response("id: 4\r\nevent: done\r\ndata: {}\r\n\r\n"));
    await new Promise<void>((resolve, reject) => openEventSource("/api/runs/demo/events", {
      lastEventId: "3",
      onEvent(message) { if (message.event === "done") resolve(); },
      onError: reject
    }));
    for (const [path, init] of fetchMock.mock.calls.slice(-2)) {
      expect(path).not.toContain("sample");
      expect(init.headers.get("Authorization")).toBe("Bearer sample");
      expect(init).toMatchObject({ mode: "same-origin", redirect: "error" });
    }
    expect(fetchMock.mock.calls.at(-1)?.[1].headers.get("Last-Event-ID")).toBe("3");
    await expect(api.products()).rejects.toMatchObject({ status: 401 });
    expect(authenticationRequired()).toBe(true);
    unsubscribe();
  });

  it("resumes a truncated event stream from the last complete event", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("id: 1\nevent: log\ndata: first\n\nid: 2\nevent: log\ndata: part"))
      .mockResolvedValueOnce(new Response("id: 2\nevent: done\ndata: {}\n\n"));
    vi.stubGlobal("fetch", fetchMock);
    const events: string[] = [];
    const source = openEventSource("/api/runs/demo/events", { onEvent: (message) => events.push(message.event) });
    await vi.advanceTimersByTimeAsync(2000);
    expect(events).toEqual(["log", "done"]);
    expect(fetchMock.mock.calls[1]?.[1].headers.get("Last-Event-ID")).toBe("1");
    expect(source.getLastEventId()).toBe("2");
    source.close();
  });

  it("stops reconnecting after repeated empty responses", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockImplementation(async () => new Response(""));
    vi.stubGlobal("fetch", fetchMock);
    const onError = vi.fn();
    const source = openEventSource("/api/runs/demo/events", { onEvent: vi.fn(), onError });
    await vi.advanceTimersByTimeAsync(45_000);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(8);
    source.close();
  });
});
