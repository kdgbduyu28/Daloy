export function Waking() {
  return (
    <main className="flex min-h-screen items-center justify-center p-6">
      <div className="card max-w-sm text-center" role="status">
        <div className="mx-auto mb-3 h-8 w-8 animate-spin rounded-full border-4 border-daloy-100 border-t-daloy-600" />
        <h1 className="font-semibold">Waking up the API…</h1>
        <p className="muted mt-1 text-sm">
          Daloy runs on a free server that sleeps when nobody is using it. It takes up to a minute to start.
        </p>
      </div>
    </main>
  );
}
