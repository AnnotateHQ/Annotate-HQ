import client from './client';
import type { Review, ReviewComment } from '../types';

export async function listReviews(sampleId: string, resolved?: boolean): Promise<Review[]> {
  const params: Record<string, string> = { sample_id: sampleId };
  if (resolved !== undefined) params.resolved = String(resolved);
  const { data } = await client.get<Review[]>('/reviews', { params });
  return data;
}

export async function createReview(body: {
  sample_id: string;
  text: string;
  frame_number?: number | null;
  region?: Record<string, unknown> | null;
}): Promise<Review> {
  const { data } = await client.post<Review>('/reviews', body);
  return data;
}

export async function resolveReview(reviewId: string, resolved: boolean): Promise<Review> {
  const { data } = await client.put<Review>(`/reviews/${reviewId}/resolve`, { resolved });
  return data;
}

export async function addComment(reviewId: string, text: string): Promise<ReviewComment> {
  const { data } = await client.post<ReviewComment>(`/reviews/${reviewId}/comments`, { text });
  return data;
}

export async function deleteReview(reviewId: string): Promise<void> {
  await client.delete(`/reviews/${reviewId}`);
}
