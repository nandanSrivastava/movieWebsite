import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { getRequestUser } from '@/lib/requestAuth';
import { revalidateCatalogPages } from '@/lib/revalidate';
import type { Movie } from '@/lib/types';
import { z } from 'zod';

// Postgres can't store a NUL character. Pasted text sometimes carries one.
const text = (field: z.ZodString) => field.refine(v => !v.includes('\u0000'), 'Remove the hidden characters from the text and try again.');

const DURATION_RULE = 'Enter the film’s length in minutes, from 1 to 600.';

const movieSchema = z.object({
  title: text(z.string({ error: 'Movie title is required' }).trim().min(1, 'Movie title is required').max(200, 'That title is too long. Use at most 200 characters.')),
  synopsis: text(z.string().trim().max(5000, 'That synopsis is too long. Use at most 5,000 characters.')).optional(),
  genre: text(z.string().trim().max(100, 'That genre is too long. Use at most 100 characters.')).optional(),
  language: text(z.string().trim().max(60, 'That language is too long. Use at most 60 characters.')).optional(),
  duration_minutes: z.coerce.number({ error: DURATION_RULE }).int(DURATION_RULE).min(1, DURATION_RULE).max(600, DURATION_RULE).optional(),
  certification: text(z.string().trim().max(10, 'Certification is too long.')).optional(),
  poster_url: z.string().trim().max(2000, 'That poster link is too long.').optional(),
  trailer_url: z.string().trim().max(2000, 'That trailer link is too long.').optional(),
  is_featured: z.boolean().optional(),
});

// Editing: anything left out stays as it was
const movieEditSchema = movieSchema.partial().extend({
  id: z.string().min(1).max(100),
  is_active: z.boolean().optional(),
});

async function isAdmin(req: NextRequest): Promise<boolean> {
  try {
    return (await getRequestUser(req))?.role === 'admin';
  } catch {
    return false;
  }
}

// Posters render in <img>, trailers in an <iframe>: only plain https links
const optionalHttpsUrl = (value: unknown) => {
  if (!value) return '';
  try {
    const url = new URL(String(value));
    return url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
};

export async function GET(req: NextRequest) {
  try {
    if (!(await isAdmin(req))) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
    }
    // Hidden films too, or there'd be no way to bring one back
    const movies = await db.getAllMovies();
    return NextResponse.json({ movies });
  } catch (err) {
    console.error('Fetch movies error:', err);
    return NextResponse.json({ error: 'Could not load movies' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    if (!(await isAdmin(req))) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
    }
    const parsed = movieSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0]?.message || 'Invalid movie details' }, { status: 400 });
    }
    const { title, synopsis, genre, language, duration_minutes, certification, poster_url, trailer_url, is_featured } = parsed.data;

    const posterUrl = optionalHttpsUrl(poster_url);
    const trailerUrl = optionalHttpsUrl(trailer_url);
    if (posterUrl === null || trailerUrl === null) {
      return NextResponse.json({ error: 'Poster and trailer links must be https:// URLs' }, { status: 400 });
    }

    const newMovie = await db.createMovie({
      title,
      synopsis: synopsis || '',
      genre: genre || '',
      language: language || 'Hindi',
      duration_minutes: duration_minutes ?? 120,
      certification: certification || 'UA',
      poster_url: posterUrl,
      trailer_url: trailerUrl,
      // Left out unless set, so adding a film doesn't depend on this column existing
      ...(is_featured ? { is_featured: true } : {}),
      is_active: true
    });

    revalidateCatalogPages(newMovie.id);
    return NextResponse.json({ success: true, movie: newMovie });
  } catch (err) {
    console.error('Create movie error:', err);
    return NextResponse.json({ error: 'Failed to create movie' }, { status: 500 });
  }
}

/** Fix a film's details, or hide it from the site without losing its history. */
export async function PATCH(req: NextRequest) {
  try {
    if (!(await isAdmin(req))) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
    }
    const parsed = movieEditSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0]?.message || 'Invalid movie details' }, { status: 400 });
    }
    const { id, poster_url, trailer_url, ...fields } = parsed.data;

    const existing = await db.getMovieById(id);
    if (!existing) {
      return NextResponse.json({ error: 'That movie no longer exists.' }, { status: 404 });
    }

    const changes: Partial<Movie> = { ...fields };
    for (const [key, value] of [['poster_url', poster_url], ['trailer_url', trailer_url]] as const) {
      if (value === undefined) continue;
      const url = optionalHttpsUrl(value);
      if (url === null) {
        return NextResponse.json({ error: 'Poster and trailer links must be https:// URLs' }, { status: 400 });
      }
      changes[key] = url;
    }

    const movie = await db.updateMovie(id, changes);
    revalidateCatalogPages(id);
    return NextResponse.json({ success: true, movie });
  } catch (err) {
    console.error('Update movie error:', err);
    return NextResponse.json({ error: 'Failed to update movie' }, { status: 500 });
  }
}
