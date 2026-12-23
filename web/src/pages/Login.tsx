import { useState, type FormEvent } from "react";
import { ApiError } from "../api/client";
import type { Role } from "../api/types";
import { useAuth } from "../auth/AuthProvider";
import { ErrorNote } from "../components/ui";
import { useTitle } from "../lib/title";

const DEMO: { role: Role; title: string; blurb: string }[] = [
  { role: "support", title: "Support", blurb: "Watch orders, replay dead letters, discard with a reason." },
  { role: "engineer", title: "Engineer", blurb: "Edit payloads, credentials, mappings and chaos." },
  { role: "admin", title: "Admin", blurb: "Everything, plus users and the audit log." },
  { role: "client", title: "Brand (Kape Tayo)", blurb: "The client portal: one brand's orders and stock." },
];

export function Login() {
  useTitle("Sign in");
  const { signIn, signInDemo } = useAuth();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  async function run(key: string, fn: () => Promise<void>) {
    setBusy(key);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(
        e instanceof ApiError && e.status === 401
          ? new Error("Wrong email or password.")
          : e instanceof ApiError && e.status === 404
            ? new Error("Demo sign-in is turned off on this server.")
            : e,
      );
    } finally {
      setBusy(null);
    }
  }

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run("form", () => signIn(email.trim(), password));
  };

  return (
    <main className="mx-auto flex min-h-screen max-w-3xl flex-col justify-center gap-6 p-4">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-semibold text-daloy-700">
          <img src="/favicon.svg" alt="" className="h-8 w-8" /> Daloy
        </h1>
        <p className="muted mt-1">
          Integration hub for Pantalan 3PL: orders from Shopify, Palengke and Sari Retail flow to the warehouse and carrier,
          and failures land somewhere a person can fix them.
        </p>
      </div>

      <section aria-labelledby="demo-heading" className="card">
        <h2 id="demo-heading" className="h2 mb-3">
          Try it with a demo account
        </h2>
        <div className="grid gap-2 sm:grid-cols-2">
          {DEMO.map((d) => (
            <button
              key={d.role}
              className="rounded-lg p-3 text-left ring-1 ring-slate-200 hover:bg-daloy-50 hover:ring-daloy-500 disabled:opacity-50"
              disabled={!!busy}
              onClick={() => void run(d.role, () => signInDemo(d.role))}
            >
              <span className="font-medium">{busy === d.role ? "Signing in…" : `Sign in as ${d.title}`}</span>
              <span className="muted mt-0.5 block text-sm">{d.blurb}</span>
            </button>
          ))}
        </div>
      </section>

      <form onSubmit={submit} className="card flex flex-col gap-3" aria-labelledby="login-heading">
        <h2 id="login-heading" className="h2">
          Sign in
        </h2>
        <label className="flex flex-col gap-1 text-sm">
          Email
          <input className="input" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Password
          <input className="input" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        <button className="btn-primary self-start" disabled={!!busy}>
          {busy === "form" ? "Signing in…" : "Sign in"}
        </button>
      </form>
      <ErrorNote error={error} />
    </main>
  );
}
