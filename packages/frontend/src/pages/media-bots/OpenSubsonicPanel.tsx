import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Library, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { openSubsonicApi, type OpenSubsonicTrack } from '@/api/music.api';
import { apiErrorMessage } from '@/lib/api-error';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { formatTime } from './shared';

/**
 * Navidrome (OpenSubsonic) connection for one server.
 * Tracks are added as library references. Auto-DJ plays them from a local playlist.
 */
export function OpenSubsonicPanel({ configId }: Readonly<{ configId: number }>) {
  const qc = useQueryClient();
  const settings = useQuery({
    queryKey: ['opensubsonic', configId],
    queryFn: () => openSubsonicApi.settings(configId),
  });
  const [enabled, setEnabled] = useState(false);
  const [url, setUrl] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [musicFolder, setMusicFolder] = useState('');
  const [query, setQuery] = useState('');
  const [tracks, setTracks] = useState<OpenSubsonicTrack[]>([]);

  useEffect(() => {
    if (!settings.data) return;
    setEnabled(settings.data.enabled);
    setUrl(settings.data.url);
    setUsername(settings.data.username);
    setMusicFolder(settings.data.musicFolder);
  }, [settings.data]);

  const save = useMutation({
    mutationFn: () => openSubsonicApi.save(configId, { enabled, url, username, password, musicFolder }),
    onSuccess: (saved) => {
      qc.setQueryData(['opensubsonic', configId], saved);
      setPassword('');
      toast.success('Navidrome settings saved');
    },
  });
  const test = useMutation({
    mutationFn: () => openSubsonicApi.test(configId),
    onSuccess: (result) => {
      let folder = '';
      if (result.folderReadable === true) folder = ' Music folder is readable.';
      else if (result.folderReadable === false) folder = ' Music folder is not readable.';
      const version = result.serverVersion ? ` (${result.serverVersion})` : '';
      toast.success(`Navidrome answered${version}.${folder}`);
    },
  });
  const search = useMutation({
    mutationFn: () => openSubsonicApi.search(configId, query),
    onSuccess: (found) => setTracks(found),
  });
  const add = useMutation({
    mutationFn: (id: string) => openSubsonicApi.add(configId, id),
    onSuccess: (_song, id) => {
      qc.invalidateQueries({ queryKey: ['songs', configId] });
      const title = tracks.find((track) => track.id === id)?.title ?? 'Track';
      toast.success(`Added ${title}. Put it in a local playlist to use it with Auto-DJ.`);
    },
  });

  return (
    <Card>
      <CardHeader className="p-3 pb-0">
        <CardTitle className="flex items-center gap-2 text-sm">
          <Library className="h-4 w-4" aria-hidden="true" /> Navidrome
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 p-3">
        <p className="text-xs text-muted-foreground">
          Search a Navidrome server and add tracks to this library without copying them.
          Playback reads a mounted music folder when the file is there, and otherwise streams the track.
          Add the tracks to a local playlist, then choose that playlist for Auto-DJ.
        </p>
        {settings.isError && <p role="alert" className="text-sm text-destructive">{apiErrorMessage(settings.error, 'Could not load Navidrome settings')}</p>}
        {settings.isPending && <output className="block text-sm text-muted-foreground">Loading Navidrome settings…</output>}
        {settings.data && (
          <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); save.mutate(); }}>
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="navidrome-enabled">Use Navidrome for playback</Label>
              <Switch id="navidrome-enabled" checked={enabled} onCheckedChange={setEnabled} disabled={save.isPending} />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor="navidrome-url">Server URL</Label>
                <Input id="navidrome-url" value={url} onChange={(event) => setUrl(event.target.value)} placeholder="http://navidrome.example:4533" autoComplete="off" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="navidrome-user">User name</Label>
                <Input id="navidrome-user" value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="off" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="navidrome-password">Password</Label>
                <Input id="navidrome-password" type="password" value={password} onChange={(event) => setPassword(event.target.value)}
                  placeholder={settings.data?.hasPassword ? 'Saved password kept if empty' : 'Password'} autoComplete="new-password" />
              </div>
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor="navidrome-folder">Music folder</Label>
                <Input id="navidrome-folder" value={musicFolder} onChange={(event) => setMusicFolder(event.target.value)} placeholder="/media/music" autoComplete="off" />
                <p className="text-xs text-muted-foreground">
                  Optional. The folder this manager can read, when it is the same path Navidrome uses.
                  Turn on Report Real Path in Navidrome so the file can be matched. Leave empty to stream every track.
                  Loopback addresses are not opened. Use the LAN address of the Navidrome server for streaming.
                </p>
              </div>
            </div>
            {save.isError && <p role="alert" className="text-sm text-destructive">{apiErrorMessage(save.error, 'Could not save Navidrome settings')}</p>}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" size="sm" disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save Navidrome'}</Button>
              <Button type="button" size="sm" variant="outline" disabled={test.isPending} onClick={() => test.mutate()}>
                {test.isPending ? 'Checking…' : 'Test connection'}
              </Button>
            </div>
            {test.isError && <p role="alert" className="text-sm text-destructive">{apiErrorMessage(test.error, 'Navidrome could not be reached')}</p>}
          </form>
        )}
        <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => { event.preventDefault(); if (query.trim()) search.mutate(); }}>
          <Label htmlFor="navidrome-search" className="sr-only">Search Navidrome</Label>
          <Input id="navidrome-search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search Navidrome" className="max-w-sm" />
          <Button type="submit" size="sm" variant="outline" disabled={search.isPending || !query.trim()}>
            {search.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Search'}
          </Button>
        </form>
        {search.isError && <p role="alert" className="text-sm text-destructive">{apiErrorMessage(search.error, 'Navidrome search failed')}</p>}
        {search.isSuccess && tracks.length === 0 && <p className="text-xs text-muted-foreground">No tracks matched.</p>}
        {tracks.length > 0 && (
          <div className="space-y-1">
            {tracks.map((track) => (
              <div key={track.id} className="flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-medium">{track.title}</p>
                  <p className="truncate text-[10px] text-muted-foreground">
                    {[track.artist, track.album].filter(Boolean).join(' - ') || 'Unknown artist'}
                    {track.duration != null ? ` · ${formatTime(track.duration)}` : ''}
                  </p>
                </div>
                <Button type="button" size="sm" variant="outline" className="h-7 text-xs" disabled={add.isPending}
                  onClick={() => add.mutate(track.id)}>
                  Add
                </Button>
              </div>
            ))}
          </div>
        )}
        {add.isError && <p role="alert" className="text-sm text-destructive">{apiErrorMessage(add.error, 'Could not add that track')}</p>}
      </CardContent>
    </Card>
  );
}
