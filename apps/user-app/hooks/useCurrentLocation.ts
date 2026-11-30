import { useCallback } from 'react';
import { useAtom } from 'jotai';
import { locationAtom, getCurrentLocation } from '@/lib/location';

export function useLocation() {
  const [location, setLocation] = useAtom(locationAtom);
  const refreshLocation = useCallback(async () => {
    const coords = await getCurrentLocation();
    setLocation(coords);
    return coords;
  }, [setLocation]);

  return {
    location,
    refreshLocation,
  };
}
