const { S3Client, PutBucketCorsCommand } = require('@aws-sdk/client-s3');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const bucket = process.env.AWS_S3_BUCKET_NAME;
if (!bucket) {
    throw new Error('AWS_S3_BUCKET_NAME must be configured before setting bucket CORS.');
}

const allowedOrigins = (process.env.CLIENT_URL || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

if (process.env.NODE_ENV !== 'production') {
    allowedOrigins.push('http://localhost:5173', 'http://localhost:5174');
}

if (allowedOrigins.length === 0) {
    throw new Error('Set CLIENT_URL to the deployed frontend origin before setting bucket CORS.');
}

if (Boolean(process.env.AWS_ACCESS_KEY_ID) !== Boolean(process.env.AWS_SECRET_ACCESS_KEY)) {
    throw new Error('Configure both AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, or use the AWS default credential provider.');
}

const s3Client = new S3Client({
    region: process.env.AWS_REGION || 'us-west-004',
    ...(process.env.AWS_S3_ENDPOINT && {
        endpoint: process.env.AWS_S3_ENDPOINT,
        forcePathStyle: true,
    }),
    ...(process.env.AWS_ACCESS_KEY_ID && {
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
      },
    }),
});

const corsRules = {
    Bucket: bucket,
    CORSConfiguration: {
        CORSRules: [
            {
                AllowedHeaders: ['*'],
                AllowedMethods: ['GET', 'HEAD', 'PUT'],
                AllowedOrigins: [...new Set(allowedOrigins)],
                ExposeHeaders: ['ETag', 'Content-Length', 'Content-Range', 'Accept-Ranges'],
                MaxAgeSeconds: 3600,
            },
        ],
    },
};

async function updateCors() {
    try {
        const command = new PutBucketCorsCommand(corsRules);
        await s3Client.send(command);
        console.log(`✅ CORS policy updated successfully for bucket "${bucket}".`);
    } catch (error) {
        console.error('❌ Error updating bucket CORS:', error.message);
        process.exitCode = 1;
    }
}

updateCors();