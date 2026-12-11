import type {
  Catalog,
  SearchInput,
  SearchPage,
  Trip,
} from '@kwikbus/contracts';
import { createFileRoute, useRouter } from '@tanstack/react-router';
import { createServerFn } from '@tanstack/react-start';
import { appendResponseHeader, getRequest } from '@tanstack/react-start/server';
import { useEffect, useState } from 'react';
import { apiFetch } from '../api.server';
import { Dialog } from '../features/dialog';
import { Legal } from '../features/legal';
import type { Session } from '../features/models';
import { ReservationReviewScreen } from '../features/reservation-review';
import { MyBookings } from '../features/reservations';
import { SearchForm, type SearchValues } from '../features/search';
import { isId, textIf } from '../features/search-params';
import { SeatPicker } from '../features/seat-picker';
import {
  Help,
  LandingContent,
  SiteFooter,
  SiteHeader,
} from '../features/site-shell';
import { TripResults } from '../features/trip-results';
import { refreshOnReturn, whenVisible } from '../features/visibility';

const getInitialData = createServerFn({ method: 'GET' })
  .validator(
    (
      input: Pick<
        PageSearch,
        'from' | 'to' | 'date' | 'adults' | 'sort' | 'cursor' | 'limit'
      > & { results: boolean },
    ) => {
      if (
        Object.values(input).some(
          (v) => typeof v === 'string' && v.length > 1200,
        )
      )
        throw new Error('Invalid search.');
      return input;
    },
  )
  .handler(async ({ data }) => {
    const query = new URLSearchParams({
      from: data.from ?? '',
      to: data.to ?? '',
      date: data.date ?? '',
    });
    for (const field of ['adults', 'sort', 'cursor', 'limit'] as const)
      if (data[field] !== undefined) query.set(field, String(data[field]));
    const api = (path: string, headers?: HeadersInit) =>
      apiFetch(
        new Request(`http://kwikbus.internal/api/v1/${path}`, { headers }),
      );
    const [sessionResponse, catalogResponse, tripsResponse] = await Promise.all(
      [
        api('session', { cookie: getRequest().headers.get('cookie') ?? '' }),
        api('catalog'),
        data.results ? api(`trips?${query}`) : null,
      ],
    );
    if (
      !sessionResponse.ok ||
      !catalogResponse.ok ||
      (tripsResponse && tripsResponse.status >= 500)
    )
      throw new Error('Journeys are temporarily unavailable.');
    for (const cookie of sessionResponse.headers.getSetCookie())
      appendResponseHeader('Set-Cookie', cookie);
    return {
      session: (await sessionResponse.json()) as Session,
      catalog: (await catalogResponse.json()) as Catalog,
      page: (tripsResponse
        ? await tripsResponse.json()
        : { trips: [] }) as SearchPage,
    };
  });
type View = 'results' | 'bookings' | 'help' | 'privacy' | 'terms' | 'review';
const views = ['results', 'bookings', 'help', 'privacy', 'terms', 'review'];
const isDate = (text: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(text) &&
  !Number.isNaN(Date.parse(text)) &&
  new Date(text).toISOString().slice(0, 10) === text;
const countUpTo = (max: number, value: unknown) => {
  const count = Number(value);
  return Number.isInteger(count) && count >= 1 && count <= max
    ? count
    : undefined;
};
const readSearch = (input: Record<string, unknown>) => ({
  view: views.includes(String(input.view)) ? (input.view as View) : undefined,
  authError:
    input.authError === true || input.authError === 'true' ? true : undefined,
  from: textIf(input.from, (text) => text.length < 100),
  to: textIf(input.to, (text) => text.length < 100),
  date: textIf(input.date, isDate),
  pickup: textIf(input.pickup, isId),
  drop: textIf(input.drop, isId),
  bookingId: textIf(input.bookingId, isId),
  trip: textIf(input.trip, (text) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      text,
    ),
  ),
  seats: textIf(input.seats, (text) =>
    /^[0-9]{1,2}[A-D](,[0-9]{1,2}[A-D]){0,3}$/.test(text),
  ),
  sort: input.sort === 'price' ? ('price' as SearchInput['sort']) : undefined,
  cursor: textIf(input.cursor, (text) => text.length <= 1200),
  limit: countUpTo(20, input.limit),
  adults: countUpTo(4, input.adults),
});
type PageSearch = Partial<ReturnType<typeof readSearch>>;
const noSeats = { trip: undefined, seats: undefined };
const noJourney = { ...noSeats, pickup: undefined, drop: undefined };
export const Route = createFileRoute('/')({
  validateSearch: (input: Record<string, unknown>): PageSearch =>
    readSearch(input),
  loaderDeps: ({ search }) => ({
    from: search.from,
    to: search.to,
    date: search.date,
    adults: search.adults,
    sort: search.sort,
    cursor: search.cursor,
    limit: search.limit,
    results: search.view === 'results',
  }),
  loader: ({ deps }) => getInitialData({ data: deps }),
  component: Home,
});
function Home() {
  const router = useRouter();
  const { session, catalog, page } = Route.useLoaderData(),
    search = Route.useSearch(),
    navigate = Route.useNavigate();
  const updateSearch = (changes: PageSearch, replace = false) =>
    navigate({ search: { ...search, ...changes }, replace });
  const [accountOpen, setAccountOpen] = useState(Boolean(search.authError));
  const listedTrip = page.trips.find((trip) => trip.id === search.trip) ?? null;
  const [restoredTrip, setRestoredTrip] = useState<Trip | null>(null),
    [tripError, setTripError] = useState('');
  const selectedTrip =
    listedTrip ?? (restoredTrip?.id === search.trip ? restoredTrip : null);
  useEffect(() => {
    if (!search.trip || listedTrip) return;
    const controller = new AbortController();
    setTripError('');
    void (async () => {
      try {
        const response = await fetch(`/api/v1/trips/${search.trip}`, {
          signal: controller.signal,
        });
        const gone = response.status === 404;
        if (!response.ok && !gone) throw new Error();
        const trip = gone ? null : ((await response.json()) as Trip);
        if (controller.signal.aborted) return;
        setRestoredTrip(trip);
        if (gone)
          setTripError(
            'This journey is no longer available. Close this panel and choose another journey.',
          );
      } catch {
        if (!controller.signal.aborted)
          setTripError(
            'This journey could not be loaded. Close this panel and search again.',
          );
      }
    })();
    return () => controller.abort();
  }, [search.trip, listedTrip]);
  useEffect(() => {
    const refresh = () => void router.invalidate();
    const channel = new BroadcastChannel('kwikbus:session');
    channel.onmessage = whenVisible(refresh);
    const announce = () => channel.postMessage('changed');
    // A fresh document after an OAuth callback must also refresh other tabs.
    announce();
    const stopRefreshing = refreshOnReturn(refresh);
    window.addEventListener('kwikbus:session', announce);
    return () => {
      channel.close();
      stopRefreshing();
      window.removeEventListener('kwikbus:session', announce);
    };
  }, [router]);
  useEffect(() => {
    if (session.user && search.authError) {
      setAccountOpen(false);
      void updateSearch({ authError: undefined }, true);
    }
  }, [session.user, search, navigate]);
  const values: SearchValues = {
    from: search.from ?? catalog.defaults?.from ?? '',
    to: search.to ?? catalog.defaults?.to ?? '',
    date: search.date ?? catalog.defaults?.date ?? catalog.today,
    adults: search.adults ?? 1,
  };
  const show = (view?: View) => void updateSearch({ view, ...noJourney });
  const showReview = (bookingId: string) =>
    void navigate({ search: { view: 'review', bookingId } });
  const doSearch = (v: SearchValues) =>
    navigate({
      search: { view: 'results', ...v, sort: search.sort, limit: search.limit },
    });
  return (
    <>
      <SiteHeader
        session={session}
        compact={search.view === 'results'}
        onHome={() => show()}
        onBookings={() => show('bookings')}
        onHelp={() => show('help')}
        accountOpen={accountOpen}
        setAccountOpen={setAccountOpen}
      />
      <main id="main">
        {search.authError && (
          <p className="auth-return-error content-width" role="alert">
            Google sign-in wasn’t completed. Please try again or use email.
          </p>
        )}
        {!search.view ? (
          <>
            <section className="hero">
              <div className="hero-image-container">
                <picture>
                  <source
                    srcSet="/reference/hero-desktop.avif"
                    media="(min-width:1200px)"
                  />
                  <source
                    srcSet="/reference/hero-tablet.avif"
                    media="(min-width:600px)"
                  />
                  <img
                    src="/reference/hero-mobile.avif"
                    alt=""
                    fetchPriority="high"
                  />
                </picture>
              </div>
              <div className="hero-content">
                <h1>Book bus tickets online</h1>
                <SearchForm
                  key={`home-${values.from}-${values.to}-${values.date}`}
                  initial={values}
                  catalog={catalog}
                  onSearch={doSearch}
                />
              </div>
            </section>
            <LandingContent
              onSearch={() => doSearch(values)}
              onHelp={() => show('help')}
            />
          </>
        ) : search.view === 'results' ? (
          <>
            <div className="results-search">
              <SearchForm
                autoSearch
                key={`${values.from}-${values.to}-${values.date}`}
                initial={values}
                catalog={catalog}
                onSearch={doSearch}
              />
            </div>
            <div className="results-background">
              <TripResults
                page={page}
                order={search.sort ?? 'departure'}
                onOrder={(sort) =>
                  void updateSearch({ sort, cursor: undefined, ...noSeats })
                }
                onNext={() =>
                  void updateSearch({ cursor: page.nextCursor, ...noSeats })
                }
                onFirst={() => void updateSearch({ cursor: undefined })}
                hasCursor={Boolean(search.cursor)}
                through={catalog.through}
                search={values}
                onDay={(date) => doSearch({ ...values, date })}
              />
            </div>
          </>
        ) : search.view === 'review' && search.bookingId ? (
          <ReservationReviewScreen
            key={`${session.user?.id ?? 'guest'}-${search.bookingId}`}
            id={search.bookingId}
            signedIn={Boolean(session.user)}
            onSignIn={() => setAccountOpen(true)}
            onBack={() => show('bookings')}
          />
        ) : search.view === 'bookings' ? (
          <MyBookings
            key={session.user?.id ?? 'guest'}
            signedIn={Boolean(session.user)}
            onReview={showReview}
            onSignIn={() => setAccountOpen(true)}
          />
        ) : search.view === 'privacy' || search.view === 'terms' ? (
          <Legal kind={search.view} />
        ) : (
          <Help />
        )}
      </main>
      <SiteFooter />
      {search.trip && !selectedTrip && !accountOpen && (
        <Dialog
          title="Journey"
          returnFocusId={`journey-${search.trip}`}
          onClose={() => void updateSearch({ trip: undefined }, true)}
        >
          <div className="dialog-content">
            <p role={tripError ? 'alert' : 'status'}>
              {tripError || 'Loading journey…'}
            </p>
          </div>
        </Dialog>
      )}
      {selectedTrip && !accountOpen && (
        <SeatPicker
          key={selectedTrip.id}
          trip={selectedTrip}
          adults={values.adults}
          signedIn={Boolean(session.user)}
          initialSelected={search.seats?.split(',')}
          initialPickup={search.pickup}
          initialDrop={search.drop}
          onSignIn={async (seats, pickup, drop) => {
            await router.invalidate();
            await updateSearch({
              trip: selectedTrip.id,
              seats: seats.join(','),
              pickup,
              drop,
            });
            setAccountOpen(true);
          }}
          onClose={() => void updateSearch(noJourney, true)}
          onReserved={showReview}
        />
      )}
    </>
  );
}
