import { Module } from '@nestjs/common';
import { SpeechService } from './speech.service.js';
import { TranscriptionClient } from './transcription.client.js';

/**
 * The shared speech pipeline (#1424): local file in, masked segments out. No
 * controller and no config of its own — the client reads `TRANSCRIPTION_*` in
 * its constructor. Imported by the worker side only; the API never transcribes.
 */
@Module({
  providers: [SpeechService, TranscriptionClient],
  exports: [SpeechService, TranscriptionClient],
})
export class SpeechModule {}
