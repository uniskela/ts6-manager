import {
  videoStartDefaults,
  videoStartRequest,
  videoOptionsSummary,
  type VideoStartOptions,
} from '@/lib/video-options';

import {
  QUALITY_OPTIONS,
  ENCODER_OPTIONS,
  NO_VIEWER_TIMEOUT_OPTIONS,
} from '@/lib/video-streaming';

import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useMutation } from '@tanstack/react-query';
import { Film, Play, Square, Search, Tv, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import api from '@/api/client';
import { musicBotsApi } from '@/api/music.api';
import { apiErrorMessage } from '@/lib/api-error';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardContent } from '@/components/ui/card';

type Category = 'all' | 'movie' | 'series' | 'other';

type MediaItem = {
  file: string;
  title: string;
  category: 'movie' | 'series' | 'other';
  folder: string;
};

type MediaPage = {
  items: MediaItem[];
  total: number;
  page: number;
  pageSize: number;
};

type Bot = {
  id: number;
  name: string;
  status: string;
  serverConfigId: number;
};

export default function LocalMedia() {
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<Category>('all');
  const [page, setPage] = useState(1);
  const [botId, setBotId] = useState('');

  const [videoSettings, setVideoSettings] =
    useState<VideoStartOptions>(() => videoStartDefaults('auto'));

  const bots = useQuery({
    queryKey: ['local-media-bots'],
    queryFn: async (): Promise<Bot[]> => musicBotsApi.list(),
    refetchInterval: 10000,
  });

  const media = useQuery({
    queryKey: ['local-media', query, category, page],
    queryFn: () => api.get<MediaPage>('/music-bots/local-media', {
      params: { search: query, category, page },
    }).then(r => r.data),
  });

  const bot = bots.data?.find(b => String(b.id) === botId);

  const playback = useMutation({
    mutationFn: async (action: { botId: number; file?: string }) => {
      if (!action.file) {
        return musicBotsApi.stopStream(action.botId);
      }

      return api.post(
        `/music-bots/${action.botId}/local-media/play`,
        {
          file: action.file,
          ...videoStartRequest(videoSettings),
        },
        { timeout: 120000 },
      ).then(r => r.data);
    },
    onSuccess: (_, action) => {
      toast.success(action.file
        ? 'Wiedergabe gestartet'
        : 'Stream beendet');
    },
    onError: (error) => {
      toast.error(apiErrorMessage(error, 'Wiedergabe fehlgeschlagen'));
    },
  });

  const total = media.data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / 40));

  return (
    <div className="space-y-5">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-bold">
          <Film className="h-6 w-6" />
          Filme &amp; Serien
        </h1>
        <p className="text-sm text-muted-foreground mt-1">
          Lokale Medien direkt in TeamSpeak abspielen.
        </p>
      </div>

      <Card>
        <CardContent className="space-y-4 pt-5">
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Wiedergabebot"
              value={botId}
              disabled={playback.isPending}
              onChange={e => setBotId(e.target.value)}
              className="h-10 min-w-56 rounded-md border bg-background px-3 text-sm"
            >
              <option value="">Wiedergabebot auswählen</option>
              {bots.data?.map(b => (
                <option key={b.id} value={b.id}>
                  {b.name} ({b.status}) · Server {b.serverConfigId}
                </option>
              ))}
            </select>

            <Button
              variant="destructive"
              disabled={!bot || playback.isPending}
              onClick={() => bot && playback.mutate({ botId: bot.id })}
            >
              <Square className="mr-2 h-4 w-4" />
              Stream stoppen
            </Button>

            {bot && (
              <Link
                to={`/bot-hub/${bot.id}`}
                className="text-sm text-muted-foreground underline"
              >
                Bot-Konsole öffnen
              </Link>
            )}
          </div>

          {bots.isError && (
            <p className="text-sm text-destructive">
              Bots konnten nicht geladen werden.
            </p>
          )}


          <div className="space-y-3 rounded-lg border p-4">
            <div className="text-sm font-semibold">
              Streaming-Einstellungen
            </div>

            <div className="grid gap-3 md:grid-cols-3">
              <div className="space-y-1">
                <label className="text-xs text-muted-foreground">
                  Quality
                </label>

                <select
                  aria-label="Video quality"
                  className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                  value={videoSettings.quality}
                  disabled={playback.isPending}
                  onChange={e => setVideoSettings(v => ({
                    ...v,
                    quality: e.target.value as VideoStartOptions['quality'],
                  }))}
                >
                  <option value="">Default quality</option>

                  {QUALITY_OPTIONS
                    .filter(o => String(o.value) !== '' &&
                      String(o.value) !== '2160p')
                    .map(o => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                </select>
              </div>

              <div className="space-y-1">
                <label className="text-xs text-muted-foreground">
                  Encoder
                </label>

                <select
                  aria-label="Video encoder"
                  className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                  value={videoSettings.encoder}
                  disabled={playback.isPending}
                  onChange={e => setVideoSettings(v => ({
                    ...v,
                    encoder: e.target.value as VideoStartOptions['encoder'],
                  }))}
                >
                  <option value="">Default encoder</option>

                  {ENCODER_OPTIONS
                    .filter(o => String(o.value) !== '')
                    .map(o => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                </select>
              </div>

              <div className="space-y-1">
                <label className="text-xs text-muted-foreground">
                  Auto-Stop
                </label>

                <select
                  aria-label="Auto-stop"
                  className="h-10 w-full rounded-md border bg-background px-3 text-sm"
                  value={videoSettings.noViewerTimeout}
                  disabled={playback.isPending}
                  onChange={e => setVideoSettings(v => ({
                    ...v,
                    noViewerTimeout: e.target.value,
                  }))}
                >
                  <option value="">Default auto-stop</option>

                  {NO_VIEWER_TIMEOUT_OPTIONS
                    .filter(o => String(o.value) !== '')
                    .map(o => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                </select>
              </div>
            </div>

            <p className="text-xs text-muted-foreground">
              {videoOptionsSummary(videoSettings).split(' · ').slice(0, -1).join(' · ')}
              {' · File'}
            </p>

            <p className="text-xs text-muted-foreground">
              Individuelle Einstellungen gelten beim neuen Streamstart.
              Zum Wechseln der Qualitaet oder des Encoders zuerst
              den laufenden Stream stoppen.
            </p>
          </div>

          <form
            className="flex flex-wrap gap-2"
            onSubmit={e => {
              e.preventDefault();
              setPage(1);
              setQuery(search.trim());
            }}
          >
            <Input
              className="min-w-48 flex-1"
              placeholder="Film, Serie oder Episode suchen..."
              value={search}
              onChange={e => {
                setSearch(e.target.value);
                if (!e.target.value) {
                  setQuery('');
                  setPage(1);
                }
              }}
            />

            <Button type="submit">
              <Search className="mr-2 h-4 w-4" />
              Suchen
            </Button>

            <Button
              type="button"
              variant="outline"
              onClick={() => media.refetch()}
            >
              <RefreshCw className="h-4 w-4" />
            </Button>
          </form>

          <div className="flex gap-2">
            {([
              ['all', 'Alle'],
              ['movie', 'Filme'],
              ['series', 'Serien'],
              ['other', 'Sonstige'],
            ] as const).map(([value, label]) => (
              <Button
                key={value}
                size="sm"
                variant={category === value ? 'default' : 'outline'}
                onClick={() => {
                  setCategory(value);
                  setPage(1);
                }}
              >
                {label}
              </Button>
            ))}
          </div>
        </CardContent>
      </Card>

      <div className="flex items-center justify-between text-sm text-muted-foreground">
        <span>{total.toLocaleString('de-DE')} Medien</span>
        {playback.isPending && <span>Quellenwechsel läuft...</span>}
      </div>

      {media.isFetching && (
        <p className="text-sm text-muted-foreground">Medien werden geladen...</p>
      )}

      {media.isError && (
        <p className="text-sm text-destructive">
          {apiErrorMessage(media.error, 'Medienindex nicht erreichbar')}
        </p>
      )}

      <div className="grid gap-3 lg:grid-cols-2">
        {media.data?.items.map(item => (
          <Card key={item.file}>
            <CardContent className="flex items-center gap-3 p-4">
              <div className="rounded-md bg-muted p-3 shrink-0">
                {item.category === 'movie'
                  ? <Film className="h-5 w-5" />
                  : item.category === 'series'
                    ? <Tv className="h-5 w-5" />
                    : <Film className="h-5 w-5" />}
              </div>

              <div className="min-w-0 flex-1">
                <p className="break-words text-sm font-medium">
                  {item.title}
                </p>
                <p className="break-words text-xs text-muted-foreground">
                  {item.folder}
                </p>
              </div>

              <Button
                size="sm"
                disabled={!bot || playback.isPending}
                onClick={() => bot && playback.mutate({
                  botId: bot.id,
                  file: item.file,
                })}
              >
                <Play className="mr-1 h-4 w-4" />
                Start
              </Button>
            </CardContent>
          </Card>
        ))}
      </div>

      {!media.isFetching && !media.isError && total === 0 && (
        <p className="py-8 text-center text-muted-foreground">
          Keine passenden Medien gefunden.
        </p>
      )}

      <div className="flex items-center justify-center gap-3">
        <Button
          variant="outline"
          disabled={page <= 1 || media.isFetching}
          onClick={() => setPage(p => p - 1)}
        >
          Zurück
        </Button>

        <span className="text-sm">Seite {page} / {pages}</span>

        <Button
          variant="outline"
          disabled={page >= pages || media.isFetching}
          onClick={() => setPage(p => p + 1)}
        >
          Weiter
        </Button>
      </div>
    </div>
  );
}
