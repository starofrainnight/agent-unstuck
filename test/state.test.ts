import test from "node:test"
import assert from "node:assert/strict"
import { SessionStore } from "../src/state"

/**
 * The store is a bounded cache: a sub-agent that opens a session per task would
 * otherwise grow the map for the life of the process. The eviction policy is
 * the part that has to be pinned — a wrong policy is invisible until a long
 * session silently loses the state that was counting on it.
 */

test("sessions are evicted least-recently-used", () => {
  const store = new SessionStore(3)
  const a = store.get("a")
  store.get("b")
  store.get("c")
  store.get("a") // `a` is now the most recent, not the oldest
  store.get("d") // so `b` is the one to go

  assert.equal(store.size(), 3)
  assert.equal(store.peek("a"), a, "the session that was just used survives")
  assert.equal(store.peek("d")?.id, "d")
  assert.equal(store.peek("b"), undefined, "the least recently used session is evicted")
})

test("peek does not protect a session from eviction", () => {
  const store = new SessionStore(2)
  store.get("a")
  store.get("b")
  store.peek("a")
  store.get("c")

  assert.equal(store.peek("a"), undefined, "reading a session for reporting is not using it")
})

test("a second get returns the same session, with its passes intact", () => {
  const store = new SessionStore(2)
  const first = store.get("s", 2)

  assert.equal(store.get("s", 0), first, "the same object is returned")
  assert.equal(first.allowOnce, 2, "the argument applies only when the session is created")
})
