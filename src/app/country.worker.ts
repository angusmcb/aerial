import { countryAtCentre } from './country';

onmessage = ({ data }: MessageEvent<{ id: string; bounds: number[] }>) => {
  const name = countryAtCentre(data.bounds);
  if (name) postMessage({ id: data.id, name });
};
