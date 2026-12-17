'use client';

export default function SiteAnnouncementError({ reset }: { error: Error; reset: () => void }) {
  return <div role="alert" className="min-w-0 space-y-2 rounded-lg border border-stone-200 bg-white p-4">
    <h2 className="text-lg font-semibold text-stone-950">This page could not be loaded.</h2>
    <p>Try again. If the board is unavailable, the site announcement was not changed.</p>
    <button type="button" onClick={reset} className="rounded border border-stone-300 bg-white px-3 py-2">Try again</button>
  </div>;
}
