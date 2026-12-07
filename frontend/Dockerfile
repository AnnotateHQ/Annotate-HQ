# Exact versions, so that a rebuild gives the same image; updated by hand.
FROM node:24.18.1-alpine3.24 AS build

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build

FROM nginx:1.31.5-alpine3.24
COPY --from=build /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY nginx/ /etc/nginx/annotatehq/

# The upload size limit is written at container start from
# ANNOTATEHQ_MAX_UPLOAD_GB: the base image runs /docker-entrypoint.d/*.sh
# before starting nginx. The default written into the image means the file
# nginx.conf includes always exists, so nginx still starts if an overridden
# entrypoint skips that script.
COPY docker-entrypoint.d/40-upload-limit.sh /docker-entrypoint.d/40-upload-limit.sh
RUN chmod +x /docker-entrypoint.d/40-upload-limit.sh
RUN echo 'client_max_body_size 20G;' > /etc/nginx/upload_limit.conf

EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
