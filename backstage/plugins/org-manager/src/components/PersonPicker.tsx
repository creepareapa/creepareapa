import { useEffect, useState } from 'react';
import { TextField } from '@material-ui/core';
import { Autocomplete } from '@material-ui/lab';
import { UserHit } from '../api';
import { useOrg } from './data';

/** Directory search box; only people who are enabled in AD are offered. */
export function PersonPicker({
  label, value, onChange, helperText,
}: { label: string; value: UserHit | null; onChange(u: UserHit | null): void; helperText?: string }) {
  const { client } = useOrg();
  const [q, setQ] = useState('');
  const [options, setOptions] = useState<UserHit[]>([]);

  useEffect(() => {
    if (q.length < 2) return undefined;
    let live = true;
    const t = setTimeout(() => client.searchUsers(q).then(r => live && setOptions(r), () => undefined), 200);
    return () => { live = false; clearTimeout(t); };
  }, [q, client]);

  return (
    <Autocomplete
      options={options} value={value} onChange={(_, v) => onChange(v)}
      onInputChange={(_, v) => setQ(v)} filterOptions={x => x}
      getOptionLabel={o => `${o.displayName} (${o.name})`}
      renderOption={o => <div><strong>{o.displayName}</strong><br /><small>{[o.title, o.department].filter(Boolean).join(' · ')}</small></div>}
      noOptionsText={q.length < 2 ? 'Type at least 2 characters' : 'No matching people'}
      renderInput={p => <TextField {...p} margin="dense" label={label} helperText={helperText} />}
    />
  );
}
