import * as SQLite from 'expo-sqlite'
import { initializeTranscriptDatabase } from './transcript-store'

export * from './transcript-store'

export async function openMobileDatabase(): Promise<SQLite.SQLiteDatabase> {
  const db = await SQLite.openDatabaseAsync('goodbuddy-mobile-probe.db')
  try {
    await initializeTranscriptDatabase(db)
    return db
  } catch (error) {
    await db.closeAsync().catch(() => undefined)
    throw error
  }
}
