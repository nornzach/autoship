FROM autoship/workbench:latest
COPY package.json package-lock.json /opt/fixture/
RUN npm ci --prefix /opt/fixture --cache /opt/fixture/npm --ignore-scripts --no-audit --no-fund && rm -rf /opt/fixture/node_modules
