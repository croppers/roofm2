'use client';

import { FormEvent, KeyboardEvent, useEffect, useRef, useState } from 'react';

interface AddressResult {
  label: string;
  lat: number;
  lng: number;
}

interface AddressAutocompleteProps {
  onPlaceSelected: (coords: { lat: number; lng: number }, address: string) => void;
  extraButton?: React.ReactNode;
}

export default function AddressAutocomplete({
  onPlaceSelected,
  extraButton,
}: AddressAutocompleteProps) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<AddressResult[]>([]);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [isLoading, setIsLoading] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const closeResults = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setResults([]);
        setActiveIndex(-1);
      }
    };
    document.addEventListener('pointerdown', closeResults);
    return () => {
      document.removeEventListener('pointerdown', closeResults);
      abortRef.current?.abort();
    };
  }, []);

  const selectResult = (result: AddressResult) => {
    setQuery(result.label);
    setResults([]);
    setActiveIndex(-1);
    setMessage(null);
    onPlaceSelected({ lat: result.lat, lng: result.lng }, result.label);
  };

  const searchAddress = async (event?: FormEvent) => {
    event?.preventDefault();
    const trimmedQuery = query.trim();

    if (trimmedQuery.length < 3) {
      setResults([]);
      setMessage('Enter at least three characters.');
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setIsLoading(true);
    setMessage(null);
    setActiveIndex(-1);

    try {
      const response = await fetch(`/api/geocode?q=${encodeURIComponent(trimmedQuery)}`, {
        signal: controller.signal,
      });
      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || 'Address search is temporarily unavailable.');
      }

      const nextResults = Array.isArray(data.results) ? data.results : [];
      setResults(nextResults);
      if (nextResults.length === 0) {
        setMessage('No matching addresses found. Try adding a city or ZIP code.');
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      setResults([]);
      setMessage(error instanceof Error ? error.message : 'Address search failed.');
    } finally {
      if (abortRef.current === controller) {
        setIsLoading(false);
      }
    }
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (results.length === 0) return;

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex(index => Math.min(index + 1, results.length - 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex(index => Math.max(index - 1, 0));
    } else if (event.key === 'Escape') {
      setResults([]);
      setActiveIndex(-1);
    } else if (event.key === 'Enter' && activeIndex >= 0) {
      event.preventDefault();
      selectResult(results[activeIndex]);
    }
  };

  return (
    <div ref={containerRef}>
      <form
        onSubmit={searchAddress}
        className="flex flex-col gap-2 sm:flex-row"
        role="search"
      >
        <div className="relative min-w-0 flex-1">
          <label htmlFor="address-search" className="sr-only">
            Property address
          </label>
          <input
            id="address-search"
            type="search"
            role="combobox"
            value={query}
            onChange={event => {
              setQuery(event.target.value);
              setResults([]);
              setMessage(null);
            }}
            onKeyDown={handleInputKeyDown}
            placeholder="Enter a US address"
            autoComplete="street-address"
            aria-expanded={results.length > 0}
            aria-autocomplete="list"
            aria-controls="address-results"
            aria-activedescendant={activeIndex >= 0 ? `address-result-${activeIndex}` : undefined}
            className="input-field"
          />

          {results.length > 0 && (
            <ul
              id="address-results"
              role="listbox"
              aria-label="Address search results"
              className="absolute z-[10000] mt-1 max-h-64 w-full overflow-y-auto rounded-lg border border-gray-200 bg-white shadow-lg dark:border-gray-700 dark:bg-gray-800"
            >
              {results.map((result, index) => (
                <li
                  id={`address-result-${index}`}
                  key={`${result.lat}-${result.lng}-${result.label}`}
                  role="option"
                  aria-selected={activeIndex === index}
                >
                  <button
                    type="button"
                    onClick={() => selectResult(result)}
                    className={`w-full border-b border-gray-100 px-4 py-3 text-left text-sm text-gray-700 last:border-0 hover:bg-primary-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-gray-700 ${
                      activeIndex === index ? 'bg-primary-50 dark:bg-gray-700' : ''
                    }`}
                  >
                    {result.label}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <button
          type="submit"
          disabled={isLoading}
          className="btn-primary min-h-11 min-w-24 disabled:cursor-wait disabled:opacity-60"
        >
          {isLoading ? 'Searching…' : 'Search'}
        </button>
        {extraButton}
      </form>

      <div className="mt-1 min-h-5 text-sm text-gray-600 dark:text-gray-300" aria-live="polite">
        {message}
      </div>
    </div>
  );
}
