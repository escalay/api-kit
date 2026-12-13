import { r2Store, s3Store } from '../kit/object-store/index.js'
type S3 = Parameters<typeof s3Store>[0]
type Bucket = Parameters<typeof r2Store>[0]
export const objectsOf = (source: S3 | { bucket: Bucket; prefix?: string }) =>
  'endpoint' in source ? s3Store(source) : r2Store(source.bucket, source.prefix)
